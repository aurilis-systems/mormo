import { existsSync, readFileSync, statSync, statfsSync } from "node:fs";
import { request } from "node:https";
import { availableParallelism, freemem, loadavg, totalmem, uptime } from "node:os";
import type { TLSSocket } from "node:tls";
import type { DB } from "./db.js";
import type { Alerts } from "./alerts/alerts.js";
import type { FleetTargetConfig } from "./config.js";
import type { Chain } from "./integrations/chain.js";
import type { Jovitrack } from "./integrations/jovitrack.js";
import { UPDATES_FILE, WATCH_FILE, type UpdateStatus } from "./alerts/health.js";
import { formatTime } from "./time.js"; import { RUNNER_FIX, type RunnerStatus } from "./research.js"; import { QUEUED_STUCK_MS } from "./research-core.js"; // one line: docs cite this file's line numbers
import { log } from "./log.js";

// The fleet: the host, Mormo, the Ethereum node, the owner's sites and Jovitrack, each
// checked every few minutes in code (no model) and recorded here, so fleet_status can say
// what's up now and what was down when. Alerts are deliberately narrow: only "down" and
// "back up", and never for targets whose downtime another source already alerts on
// (see the fleet section of config.ts).

export const FLEET_SCHEMA = `
CREATE TABLE IF NOT EXISTS fleet_checks (
  id INTEGER PRIMARY KEY,
  target TEXT NOT NULL,
  at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('up','degraded','down','unknown')),
  latency_ms INTEGER,
  detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS fleet_checks_target ON fleet_checks(target, at);
`;

export type FleetStatus = "up" | "degraded" | "down" | "unknown";

export interface CheckResult {
  status: FleetStatus;
  latency_ms: number | null;
  details: string;
}

export interface FleetCheck {
  target: FleetTargetConfig;
  label: string;
  run: () => Promise<CheckResult>;
}

export const LIMITS = {
  diskFreePct: 10,
  memAvailPct: 10,
  loadPerCpu: 2,
  // Same as Health's reboot-overdue alert: the nightly reboot should have handled it by then.
  rebootOverdueH: 36,
  // A block is due every 12 s; two minutes without one is a stall, five is the node's health check failing.
  blockDegradedS: 120,
  blockDownS: 300,
  slowMs: 10_000,
  // One failed sample can be a blip; two in a row is an outage worth telling the owner about.
  alertAfterSamples: 2,
  urgentAfterMin: 10,
  checkTimeoutMs: 30_000,
};

export function dur(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
}

// ── Status rules (pure, so the thresholds are tested) ─────────────────────────

export interface HostMetrics {
  uptime_s: number;
  load1: number;
  cpus: number;
  mem_avail_pct: number;
  disks: { path: string; free_pct: number }[];
  /** Unix seconds since a reboot has been pending, or null. */
  reboot_since: number | null;
  apt_errors: number;
  /** pasiphae-watch's open problems; null when its file is missing or stale. */
  watch_problems: number | null;
}

export function hostStatus(m: HostMetrics, nowS = Date.now() / 1000): CheckResult {
  const issues: string[] = [];
  for (const d of m.disks) if (d.free_pct < LIMITS.diskFreePct) issues.push(`${d.path} only ${d.free_pct.toFixed(1)}% free`);
  if (m.mem_avail_pct < LIMITS.memAvailPct) issues.push(`memory only ${m.mem_avail_pct.toFixed(0)}% available`);
  if (m.load1 / m.cpus > LIMITS.loadPerCpu) issues.push(`load ${m.load1.toFixed(1)} on ${m.cpus} CPUs`);
  const rebootH = m.reboot_since ? (nowS - m.reboot_since) / 3600 : 0;
  if (m.reboot_since && rebootH > LIMITS.rebootOverdueH) issues.push(`reboot pending for ${Math.round(rebootH)}h`);
  if (m.apt_errors) issues.push(`unattended-upgrades reported ${m.apt_errors} error${m.apt_errors === 1 ? "" : "s"}`);
  const facts = [
    `up ${dur(m.uptime_s * 1000)}`,
    `load ${m.load1.toFixed(2)}/${m.cpus} CPUs`,
    `mem ${m.mem_avail_pct.toFixed(0)}% available`,
    m.disks.map((d) => `${d.path} ${d.free_pct.toFixed(0)}% free`).join(", "),
    m.reboot_since && rebootH <= LIMITS.rebootOverdueH ? `reboot pending (${Math.round(rebootH)}h)` : "",
    m.watch_problems === null ? "pasiphae-watch not reporting" : m.watch_problems ? `pasiphae-watch: ${m.watch_problems} open problem${m.watch_problems === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  // The host can't report itself down: if it were, nothing here would run. Gaps cover that (noteGap).
  return { status: issues.length ? "degraded" : "up", latency_ms: null, details: issues.length ? `${issues.join("; ")}. ${facts.join("; ")}` : facts.join("; ") };
}

export function ethStatus(e: { block: number; age_s: number; peers: number; syncing: boolean }): CheckResult & { latency_ms: null } {
  const facts = `block ${e.block}, ${Math.round(e.age_s)} s old, ${e.peers} peer${e.peers === 1 ? "" : "s"}${e.syncing ? ", syncing" : ""}`;
  if (e.age_s > LIMITS.blockDownS) return { status: "down", latency_ms: null, details: `no new block in ${Math.round(e.age_s / 60)} min; ${facts}` };
  if (e.age_s > LIMITS.blockDegradedS || e.syncing || e.peers === 0) return { status: "degraded", latency_ms: null, details: facts };
  return { status: "up", latency_ms: null, details: facts };
}

export function httpsStatus(h: { code: number; cert_days: number | null }, warnDays: number): Omit<CheckResult, "latency_ms"> {
  const cert = h.cert_days === null ? "no certificate info" : `cert expires in ${Math.floor(h.cert_days)} days`;
  const details = `HTTP ${h.code}, ${cert}`;
  if (h.code >= 500 || (h.cert_days !== null && h.cert_days < 0)) return { status: "down", details };
  if (h.code >= 400 || (h.cert_days !== null && h.cert_days < warnDays)) return { status: "degraded", details };
  return { status: "up", details };
}

export function mormoStatus(m: { started: number; ok: boolean; version: string }, now = Date.now()): CheckResult {
  const facts = `up ${dur(now - m.started)}; ${m.version}`;
  return { status: m.ok ? "up" : "degraded", latency_ms: null, details: m.ok ? facts : `errors in the last 30 min; ${facts}` };
}

// ── Probes ────────────────────────────────────────────────────────────────────

/** What the host reports about itself: the kernel, plus the files Health already reads. */
export function readHost(disks: string[], files = { updates: UPDATES_FILE, watch: WATCH_FILE, reboot: "/run/reboot-required" }, nowMs = Date.now()): HostMetrics {
  let memAvail = freemem();
  try {
    // MemAvailable counts reclaimable cache; freemem() doesn't, and reads low on any busy host.
    const m = /^MemAvailable:\s+(\d+) kB/m.exec(readFileSync("/proc/meminfo", "utf8"));
    if (m) memAvail = Number(m[1]) * 1024;
  } catch {}
  let upd: UpdateStatus | undefined;
  try {
    if (existsSync(files.updates)) upd = JSON.parse(readFileSync(files.updates, "utf8"));
  } catch {}
  let reboot: number | null = upd?.reboot_required_since ?? null;
  if (!reboot && existsSync(files.reboot)) reboot = Math.floor(statSync(files.reboot).mtimeMs / 1000);
  let watch: number | null = null;
  try {
    if (existsSync(files.watch) && nowMs - statSync(files.watch).mtimeMs <= 10 * 60_000)
      watch = Object.keys((JSON.parse(readFileSync(files.watch, "utf8")) as { problems?: object }).problems ?? {}).length;
  } catch {}
  return {
    uptime_s: uptime(),
    load1: loadavg()[0]!,
    cpus: availableParallelism(),
    mem_avail_pct: (memAvail / totalmem()) * 100,
    disks: disks.map((path) => {
      const s = statfsSync(path);
      return { path, free_pct: (s.bavail / s.blocks) * 100 };
    }),
    reboot_since: reboot,
    apt_errors: upd?.unattended?.errors?.length ?? 0,
    watch_problems: watch,
  };
}

/** One HTTPS GET: status code, time to the response headers, and the certificate's expiry. */
export function httpsProbe(url: string, timeoutMs = 15_000): Promise<{ code: number; cert_days: number | null; ms: number }> {
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "GET", timeout: timeoutMs, headers: { "User-Agent": "Mormo fleet check" } }, (res) => {
      const ms = Math.round(performance.now() - t0);
      const cert = (res.socket as TLSSocket).getPeerCertificate?.();
      const cert_days = cert?.valid_to ? (Date.parse(cert.valid_to) - Date.now()) / 86400_000 : null;
      res.destroy(); // the body isn't needed
      resolve({ code: res.statusCode ?? 0, cert_days, ms });
    });
    req.on("timeout", () => req.destroy(new Error(`no answer in ${timeoutMs / 1000} s`)));
    req.on("error", reject);
    req.end();
  });
}

export interface FleetDeps {
  chain?: Chain;
  jovitrack?: Jovitrack;
  mormo: () => { started: number; ok: boolean; version: string };
  anthropic?: () => CheckResult;
  host?: (disks: string[]) => HostMetrics;
  research?: () => RunnerStatus;
}

export function buildChecks(targets: FleetTargetConfig[], d: FleetDeps): FleetCheck[] {
  return targets.map((t) => {
    const label = t.label || t.name;
    const timed = async <T>(fn: () => Promise<T>): Promise<{ v: T; ms: number }> => {
      const t0 = performance.now();
      const v = await fn();
      return { v, ms: Math.round(performance.now() - t0) };
    };
    let run: () => Promise<CheckResult>;
    switch (t.kind) {
      case "host":
        run = async () => hostStatus((d.host ?? readHost)(t.disks));
        break;
      case "mormo":
        run = async () => mormoStatus(d.mormo());
        break;
      case "eth":
        run = async () => {
          const chain = d.chain;
          if (!chain) return { status: "unknown", latency_ms: null, details: "no [chain] node configured" };
          // viem's public schema leaves out eth_syncing; Erigon answers it (false, or a progress object).
          const rpc = chain.client.request as (a: { method: string }) => Promise<unknown>;
          const { v, ms } = await timed(() => Promise.all([chain.client.getBlock(), rpc({ method: "net_peerCount" }), rpc({ method: "eth_syncing" })]));
          const [block, peers, syncing] = v;
          return { ...ethStatus({ block: Number(block.number), age_s: Date.now() / 1000 - Number(block.timestamp), peers: Number(peers), syncing: syncing !== false }), latency_ms: ms };
        };
        break;
      case "https":
        run = async () => {
          const p = await httpsProbe(t.url);
          const s = httpsStatus(p, t.cert_warn_days);
          return { ...s, status: s.status === "up" && p.ms > LIMITS.slowMs ? "degraded" : s.status, latency_ms: p.ms };
        };
        break;
      case "jovitrack":
        run = async () => {
          const j = d.jovitrack;
          if (!j) return { status: "unknown", latency_ms: null, details: "Jovitrack isn't configured" };
          const { ms } = await timed(() => j.ping());
          return { status: ms > LIMITS.slowMs ? "degraded" : "up", latency_ms: ms, details: `internal API answered in ${ms} ms` };
        };
        break;
      case "anthropic":
        run = async () => d.anthropic?.() ?? { status: "unknown", latency_ms: null, details: "API health isn't tracked" };
        break;
      case "research":
        run = async () => (d.research ? researchStatus(d.research()) : { status: "unknown", latency_ms: null, details: "research runner isn't configured" });
        break;
    }
    return { target: t, label, run };
  });
}

/**
 * The research runner: down when no worker beats, degraded when one beats but its setup checks
 * fail (it runs nothing), up otherwise; queue depth and the oldest queued job's age either way.
 * Unknown until the host setup has made the spool: a runner never set up isn't an outage.
 */
export function researchStatus(r: RunnerStatus): CheckResult {
  const queue = `${r.queued} queued${r.oldest_queued ? `, oldest ${dur(r.oldest_queued.age_s * 1000)}` : ""}`;
  const details = `${r.summary}; ${queue}${r.version ? `; worker ${r.version}` : ""}`.slice(0, 1000);
  if (!r.set_up) return { status: "unknown", latency_ms: null, details: r.summary };
  if (r.heartbeat !== "alive") return { status: "down", latency_ms: null, details: r.queued ? `${details}. ${RUNNER_FIX}` : details };
  if (r.failed_checks.length) return { status: "degraded", latency_ms: null, details };
  // Alive and idle with a job waiting past the stuck mark: it isn't picking jobs up.
  if (!r.current && r.oldest_queued && r.oldest_queued.age_s * 1000 > QUEUED_STUCK_MS) return { status: "degraded", latency_ms: null, details: `${details}; the worker is idle but hasn't picked up job ${r.oldest_queued.id}` };
  return { status: "up", latency_ms: null, details };
}

// ── History ───────────────────────────────────────────────────────────────────

export interface Sample {
  at: number;
  status: FleetStatus;
}

export interface Outage {
  start: number;
  /** null: still down. */
  end: number | null;
}

/**
 * Down windows within [since, now]. A window opens at the first "down" sample and closes at the
 * next "up" or "degraded" one; "unknown" (nothing could check) changes neither. `samples` are
 * oldest first and may start before `since`, so an outage already running is clipped, not lost.
 */
export function outageWindows(samples: Sample[], since: number): Outage[] {
  const out: Outage[] = [];
  let open: number | null = null;
  for (const s of samples) {
    if (s.status === "down" && open === null) open = s.at;
    else if ((s.status === "up" || s.status === "degraded") && open !== null) {
      if (s.at > since) out.push({ start: Math.max(open, since), end: s.at });
      open = null;
    }
  }
  if (open !== null) out.push({ start: Math.max(open, since), end: null });
  return out;
}

/** Share of known time in [since, now] that wasn't down; each sample holds until the next. Null without data. */
export function uptimePct(samples: Sample[], since: number, now: number): number | null {
  let total = 0;
  let up = 0;
  samples.forEach((s, i) => {
    const seg = Math.min(samples[i + 1]?.at ?? now, now) - Math.max(s.at, since);
    if (seg <= 0 || s.status === "unknown") return;
    total += seg;
    if (s.status !== "down") up += seg;
  });
  return total ? Math.round((up / total) * 1000) / 10 : null;
}

export interface FleetOptions {
  intervalMin: number;
  retainDays: number;
  tz: string;
  /** When the host last booted (ms). */
  bootAt?: () => number;
}

export class Fleet {
  private last = 0;
  private gapChecked = false;

  constructor(
    private db: DB,
    private alerts: Alerts | undefined,
    readonly checks: FleetCheck[],
    private o: FleetOptions,
  ) {}

  /** When checks were last recorded (0 before the first), and when they're next due. For the ops page. */
  get lastPoll(): number {
    return this.last;
  }

  get nextPoll(): number {
    return this.last + this.o.intervalMin * 60_000;
  }

  due(now = Date.now()): boolean {
    return now - this.last >= this.o.intervalMin * 60_000;
  }

  /** Called every scheduler tick, after Health (so its alerts are open before ours look for them). */
  async poll(now = Date.now()): Promise<void> {
    if (!this.due(now)) return;
    this.last = now;
    if (!this.gapChecked) {
      this.gapChecked = true;
      this.noteGap(now);
      this.closeRetired();
    }
    const results = await this.checkAll();
    for (const r of results) this.record(r.name, now, r);
    for (const c of this.checks) {
      try {
        await this.alertOn(c, now);
      } catch (e) {
        log.warn("fleet: alert failed", { target: c.target.name, error: String(e) });
      }
    }
    this.db.prepare("DELETE FROM fleet_checks WHERE at < ?").run(now - this.o.retainDays * 86400_000);
  }

  /** Run every check now, concurrently. A check that throws or hangs is "down" with its error. */
  async checkAll(only: (c: FleetCheck) => boolean = () => true): Promise<(CheckResult & { name: string; label: string; kind: FleetTargetConfig["kind"] })[]> {
    return Promise.all(
      this.checks.filter(only).map(async (c) => {
        let timer: NodeJS.Timeout | undefined;
        try {
          const r = await Promise.race([
            c.run(),
            new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`check took over ${LIMITS.checkTimeoutMs / 1000} s`)), LIMITS.checkTimeoutMs))),
          ]);
          return { ...r, name: c.target.name, label: c.label, kind: c.target.kind };
        } catch (e) {
          return { status: "down" as const, latency_ms: null, details: (e instanceof Error ? e.message : String(e)).slice(0, 200), name: c.target.name, label: c.label, kind: c.target.kind };
        } finally {
          clearTimeout(timer);
        }
      }),
    );
  }

  record(target: string, at: number, r: CheckResult): void {
    this.db.prepare("INSERT INTO fleet_checks(target, at, status, latency_ms, detail) VALUES(?, ?, ?, ?, ?)").run(target, at, r.status, r.latency_ms, r.details);
  }

  /**
   * Mormo was off (a deploy, a crash, a reboot), so nothing was recorded. Say what that means
   * rather than letting the last sample stand for the whole gap: Mormo itself was down, the host
   * was down only if it booted since, and everything else is unknown.
   */
  noteGap(now: number): void {
    const last = (this.db.prepare("SELECT MAX(at) AS at FROM fleet_checks").get() as { at: number | null }).at;
    if (!last || now - last <= 2 * this.o.intervalMin * 60_000) return;
    const boot = this.o.bootAt?.() ?? now - uptime() * 1000;
    for (const c of this.checks) {
      const name = c.target.name;
      if (c.target.kind === "mormo") this.record(name, last + 1, { status: "down", latency_ms: null, details: "Mormo wasn't running" });
      else if (c.target.kind === "host") {
        if (boot > last) {
          this.record(name, last + 1, { status: "down", latency_ms: null, details: "rebooted; the start of this window is approximate" });
          this.record(name, boot, { status: "up", latency_ms: null, details: "booted" });
        }
      } else this.record(name, last + 1, { status: "unknown", latency_ms: null, details: "Mormo wasn't running to check" });
    }
  }

  /**
   * A target taken out of the config is no longer checked, so nothing would ever resolve its
   * open alert, and an urgent one repeats until acked. Close those quietly; its past checks
   * stay in fleet_checks until retain_days ages them out.
   */
  closeRetired(): void {
    if (!this.alerts) return;
    const names = new Set(this.checks.map((c) => c.target.name));
    const open = this.db.prepare("SELECT DISTINCT key FROM alerts WHERE source = 'fleet' AND status IN ('open','acked') AND key LIKE 'fleet:%'").all() as { key: string }[];
    for (const { key } of open) {
      if (names.has(key.split(":")[1]!)) continue;
      const ids = this.alerts.resolve(key);
      if (ids.length) log.info("fleet: closed alerts for a removed target", { key, ids });
    }
  }

  /** The current run of "down" samples, newest first back to the last good one. */
  downRun(target: string): { count: number; since: number; detail: string } {
    const rows = this.db.prepare("SELECT at, status, detail FROM fleet_checks WHERE target = ? ORDER BY at DESC, id DESC LIMIT 500").all(target) as { at: number; status: FleetStatus; detail: string }[];
    let count = 0;
    let since = 0;
    let detail = "";
    for (const r of rows) {
      if (r.status === "unknown") continue;
      if (r.status !== "down") break;
      count++;
      since = r.at;
      detail ||= r.detail;
    }
    return { count, since, detail };
  }

  private covered(keys: string[]): boolean {
    if (!keys.length) return false;
    return !!this.db.prepare(`SELECT 1 FROM alerts WHERE key IN (${keys.map(() => "?").join(",")}) AND status IN ('open','acked') LIMIT 1`).get(...keys);
  }

  /**
   * Down for two samples: notify; down over ten minutes: urgent (the same alert, escalated, so
   * it's one thread to ack). Back up: close it and say so, once. Alerts.raise dedupes by key, so
   * re-raising every poll while it lasts sends nothing new.
   */
  async alertOn(c: FleetCheck, now: number): Promise<void> {
    if (!this.alerts || !c.target.alert) return;
    const key = `fleet:${c.target.name}`;
    const run = this.downRun(c.target.name);
    if (run.count === 0) {
      const latest = this.db.prepare("SELECT status FROM fleet_checks WHERE target = ? ORDER BY at DESC, id DESC LIMIT 1").get(c.target.name) as { status: FleetStatus } | undefined;
      // Unknown isn't recovery: keep the alert until a check actually passes.
      if (latest?.status === "unknown" || !this.alerts.resolve(key).length) return;
      const o = this.history(c.target.name, now - 86400_000, now).outages.at(-1);
      const detail = o?.end ? `It was down from ${formatTime(o.start, this.o.tz)} to ${formatTime(o.end, this.o.tz)} (about ${dur(o.end - o.start)}).` : "Resolved.";
      await this.alerts.raise({ source: "fleet", key: `${key}:ok:${now}`, severity: "notify", title: `${c.label} is back up`, detail });
      return;
    }
    if (run.count < LIMITS.alertAfterSamples || this.covered(c.target.covered_by)) return;
    const urgent = now - run.since > LIMITS.urgentAfterMin * 60_000;
    await this.alerts.raise({
      source: "fleet",
      key,
      severity: urgent ? "urgent" : "notify",
      title: `${c.label} is down`,
      detail: `Down since ${formatTime(run.since, this.o.tz)} (about ${dur(now - run.since)}): ${run.detail.slice(0, 200)}`,
    });
  }

  history(target: string, since: number, now: number): { uptime_pct: number | null; outages: Outage[]; samples: number } {
    const rows = this.db
      .prepare(
        `SELECT at, status FROM fleet_checks WHERE target = ? AND at >= COALESCE((SELECT MAX(at) FROM fleet_checks WHERE target = ? AND at < ?), ?) AND at <= ? ORDER BY at, id`,
      )
      .all(target, target, since, since, now) as unknown as Sample[];
    return { uptime_pct: uptimePct(rows, since, now), outages: outageWindows(rows, since), samples: rows.filter((r) => r.at >= since).length };
  }

  /** Current status (checked live) plus uptime and outages over the last `hours`. */
  async report(hours: number, now = Date.now()) {
    const live = await this.checkAll();
    const since = now - hours * 3600_000;
    return live.map((r) => {
      const h = this.history(r.name, since, now);
      return {
        name: r.name,
        label: r.label,
        status: r.status,
        latency_ms: r.latency_ms,
        last_checked: formatTime(now, this.o.tz),
        details: r.details,
        uptime_pct: h.uptime_pct,
        outages: h.outages.map((o) => ({ start: formatTime(o.start, this.o.tz), end: o.end ? formatTime(o.end, this.o.tz) : "ongoing", duration: dur((o.end ?? now) - o.start) })),
        recorded_checks: h.samples,
      };
    });
  }
}
