import { existsSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { connect } from "node:net";
import type { DB } from "../db.js";
import type { Alerts, Severity } from "./alerts.js";
import { kvGet, kvSet } from "../db.js";
import { hostName } from "../host.js";

// Downtime, from two directions:
// - Mormo's own dependencies, checked every 5 minutes. Two failures in a row alert
//   (urgent), and recovery closes the alert with a notice.
// - Findings from pasiphae-watch (the host's minute-by-minute node/site/service
//   watcher), which writes its confirmed problems to /run/pasiphae-watch/problems.json.
//   They join the same pipeline, so there's one place to ack.

export interface HealthCheck {
  name: string;
  label: string;
  run: () => Promise<void>;
}

export function tcpCheck(host: string, port: number, timeoutMs = 5000): () => Promise<void> {
  return () =>
    new Promise((resolve, reject) => {
      const s = connect({ host, port });
      const t = setTimeout(() => {
        s.destroy();
        reject(new Error(`no answer on ${host}:${port}`));
      }, timeoutMs);
      s.once("connect", () => {
        clearTimeout(t);
        s.end();
        resolve();
      });
      s.once("error", (e) => {
        clearTimeout(t);
        reject(e);
      });
    });
}

export function httpCheck(url: string, init?: RequestInit): () => Promise<void> {
  return async () => {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  };
}

const FAILS_TO_ALERT = 2;

export const WATCH_FILE = "/run/pasiphae-watch/problems.json";
export const UPDATES_FILE = "/var/lib/mormo-host-update/status.json"; // default for [host] updates_file

export interface UpdateStatus {
  updated_at: number;
  results?: { component: string; current: string; latest: string; action: string; detail: string }[];
  reboot_required_since: number | null;
  unattended?: { last_run: number; errors: string[] };
}

const LABELS: Record<string, string> = { node: "Node.js (Mormo's runtime)", "signal-cli": "signal-cli", caddy: "Caddy", erigon: "Erigon", lighthouse: "Lighthouse", "claude-code": "Claude Code (for self-edits)", "mormo-npm": "Mormo's npm audit" };

export class Health {
  private last = 0;
  private lastWatch = 0;
  private lastUpdates = 0;

  constructor(
    private db: DB,
    private alerts: Alerts,
    private checks: HealthCheck[],
    private watchFile = WATCH_FILE,
    private updatesFile = UPDATES_FILE,
  ) {}

  /** Each check and whether it counts as down, as the last poll left it. */
  rows(): { name: string; label: string; failing: boolean }[] {
    return this.checks.map((c) => ({ name: c.name, label: c.label, failing: Number(kvGet(this.db, `health.fails.${c.name}`) ?? 0) >= FAILS_TO_ALERT }));
  }

  async poll(): Promise<void> {
    const now = Date.now();
    if (now - this.last >= 5 * 60_000) {
      this.last = now;
      await this.runChecks();
    }
    if (now - this.lastWatch >= 60_000) {
      this.lastWatch = now;
      await this.ingestWatch();
    }
    if (now - this.lastUpdates >= 3600_000) {
      this.lastUpdates = now;
      await this.ingestUpdates(now);
    }
  }

  private async runChecks(): Promise<void> {
    for (const c of this.checks) {
      const key = `health.fails.${c.name}`;
      let error: string | undefined;
      try {
        await c.run();
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      const fails = Number(kvGet(this.db, key) ?? 0);
      if (!error) {
        kvSet(this.db, key, "0");
        if (fails >= FAILS_TO_ALERT) await this.resolve(`health:${c.name}`, `${c.label} is working again`);
        continue;
      }
      kvSet(this.db, key, String(fails + 1));
      if (fails + 1 >= FAILS_TO_ALERT)
        await this.alerts.raise({
          source: "health",
          key: `health:${c.name}`,
          severity: "urgent",
          title: `${c.label} is down`,
          detail: `Failing since about ${(fails + 1) * 5} minutes ago: ${error.slice(0, 200)}`,
        });
    }
  }

  private async resolve(key: string, title: string): Promise<void> {
    if (!this.alerts.resolve(key).length) return;
    await this.alerts.raise({ source: "health", key: `${key}:ok:${Date.now()}`, severity: "notify", title, detail: "Resolved." });
  }

  /**
   * mormo-host-update's daily report (deploy/host): failed or held updates, npm advisories
   * against Mormo, unattended-upgrades errors, and a reboot that's overdue.
   */
  async ingestUpdates(now = Date.now()): Promise<void> {
    if (!existsSync(this.updatesFile)) return;
    let s: UpdateStatus;
    try {
      s = JSON.parse(readFileSync(this.updatesFile, "utf8"));
    } catch {
      return;
    }
    const h = (x: string) => createHash("sha256").update(x).digest("hex").slice(0, 12);
    const day = new Date(now).toISOString().slice(0, 10);
    const current = new Set<string>();
    const raise = (key: string, severity: Severity, title: string, detail: string) => (current.add(key), this.alerts.raise({ source: "updates", key, severity, title, detail }));
    if (now / 1000 - s.updated_at > 50 * 3600)
      await raise(`updates-stale:${day}`, "notify", "mormo-host-update hasn't run in over two days", "Check: systemctl status mormo-host-update.timer mormo-host-update.service");
    for (const r of s.results ?? []) {
      const name = LABELS[r.component] ?? r.component;
      if (r.action === "failed" && r.component === "snapshots") await raise("update-failed:snapshots", "notify", "Old deploy snapshots weren't cleaned up", `${r.detail}. They hold copies of the database that should go after 14 days. It's tried again tomorrow; to try now: sudo mormo-snapshot prune`);
      else if (r.action === "failed") await raise(`update-failed:${r.component}:${r.latest}`, "notify", `${name} update${r.latest ? ` to ${r.latest}` : ""} failed`, `${r.detail}. It's still on ${r.current || "the old version"}; ${/rolled back$/.test(r.detail) ? "the updater tries this one again in a week" : "the updater tries again tomorrow"}.`);
      else if (r.action === "updated") await raise(`updated:${r.component}:${r.latest}`, "info", `${name} updated to ${r.latest}`, r.detail || `From ${r.current}, verified and healthy.`);
      else if (r.action === "held") await raise(`update-held:${r.component}:${r.latest}`, r.component === "node" ? "info" : "notify", `${name} ${r.latest} is out`, `${r.detail}. ${hostName()} is on ${r.current}.`);
      else if (r.action === "vulnerable") await raise(`npm-audit:${h(r.detail)}`, "notify", "Security advisories for Mormo's npm packages", `${r.detail}. The next package update takes the fixes, within two days, and asks only if something about it isn't routine.`);
    }
    if (s.reboot_required_since && now / 1000 - s.reboot_required_since > 36 * 3600)
      await raise(`reboot-overdue:${s.reboot_required_since}`, "notify", `${hostName()} needs a reboot it hasn't done`, "Updates that need a reboot (usually the kernel) have been waiting over 36 hours. The automatic 04:30 reboot didn't happen; check unattended-upgrades.");
    for (const e of s.unattended?.errors ?? []) await raise(`apt-error:${h(e)}`, "notify", "Automatic system updates hit an error", e.slice(0, 300));
    // What the report no longer says is over. News of an update that went in stays until it's read.
    const open = this.db.prepare("SELECT DISTINCT key FROM alerts WHERE source = 'updates' AND status IN ('open','acked')").all() as { key: string }[];
    for (const { key } of open) if (/^(updates-stale|update-failed|update-held|npm-audit|reboot-overdue|apt-error):/.test(key) && !current.has(key)) this.alerts.resolve(key);
  }

  /** pasiphae-watch's confirmed problems: { updated, problems: { key: [priority, text] } }. */
  private async ingestWatch(): Promise<void> {
    if (!existsSync(this.watchFile)) return;
    if ((Date.now() - statSync(this.watchFile).mtimeMs) / 60_000 <= 10) await this.resolve("watch-stale", "pasiphae-watch is reporting again");
    // A stale file means the watcher itself stopped; say so once rather than trusting old data.
    const ageMin = (Date.now() - statSync(this.watchFile).mtimeMs) / 60_000;
    if (ageMin > 10) {
      await this.alerts.raise({
        source: "pasiphae-watch",
        key: "watch-stale",
        severity: "notify",
        title: "pasiphae-watch hasn't reported in a while",
        detail: `Its status file is ${Math.round(ageMin)} minutes old; the node and site checks may not be running.`,
      });
      return;
    }
    let data: { problems?: Record<string, [string, string]> };
    try {
      data = JSON.parse(readFileSync(this.watchFile, "utf8"));
    } catch {
      return;
    }
    const current = data.problems ?? {};
    const map: Record<string, Severity> = { urgent: "urgent", high: "urgent", default: "notify", low: "info" };
    for (const [k, v] of Object.entries(current)) {
      if (!Array.isArray(v) || typeof v[1] !== "string") continue; // malformed entry: skip, don't abort the ingest
      const [priority, text] = v as [string, string];
      // Wallet and Aave checks are Mormo's own job now (with more detail); skip the watcher's copies.
      if (k.startsWith("health.") || k === "wallet-read") continue;
      await this.alerts.raise({ source: "pasiphae-watch", key: `watch:${k}`, severity: map[priority] ?? "notify", title: String(text).slice(0, 160), detail: `Reported by pasiphae-watch on ${hostName()}.` });
    }
    // Anything that was open and is no longer reported has cleared.
    const open = this.db.prepare("SELECT DISTINCT key FROM alerts WHERE source = 'pasiphae-watch' AND status IN ('open','acked') AND key LIKE 'watch:%'").all() as { key: string }[];
    for (const o of open) {
      const k = o.key.slice("watch:".length);
      if (!(k in current)) await this.resolve(o.key, "Resolved: " + (this.db.prepare("SELECT title FROM alerts WHERE key = ? ORDER BY id DESC LIMIT 1").get(o.key) as { title: string }).title);
    }
  }
}
