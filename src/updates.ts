import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Alerts } from "./alerts/alerts.js";
import type { UpdateStatus } from "./alerts/health.js";
import { DATASETS, type DatasetName, readManifest } from "./data/manifest.js";
import { kvGet, kvSet, type DB } from "./db.js";
import { log } from "./log.js";
import type { Report, Source } from "./research-core.js";
import type { Research } from "./research.js";
import type { SelfEdit } from "./selfedit.js";

// Keeping everything Mormo uses current (docs/host.md, "Updates"). This part does the browser and
// asks for the weekly package build; the host updater and the data worker run on their own timers and
// leave a report. status() puts all of it in one list, and check() says when something falls behind.

/** The oldest browser Mormo will run: the version this code was tested with. Updates only go up from here. */
export const BROWSER = { name: "@context-dot-dev/blood-browser-linux-x64", version: "0.1.13", sha256: "ae42ceb9ec3f8aca049c466fe900d99f8f6269aeba15025d3bc3f96bde982a93" } as const;

export interface Pin {
  version: string;
  sha256: string;
}
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const HASH = /^[0-9a-f]{64}$/;

export function newer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x![i] !== y![i]) return x![i]! > y![i]!;
  return false;
}

/** The browser to run: the last version that passed its trial, or the one in the code if that's newer. */
export function browserPin(db: DB): Pin {
  try {
    const p = JSON.parse(kvGet(db, "browser.pin") ?? "null") as Pin | null;
    if (p && VERSION.test(p.version) && HASH.test(p.sha256) && newer(p.version, BROWSER.version)) return { version: p.version, sha256: p.sha256 };
  } catch {}
  return { version: BROWSER.version, sha256: BROWSER.sha256 };
}

export const browserSource = (version: string): Source => ({ kind: "npm", name: BROWSER.name, version });

const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** Its makers fix only the latest release and say to update every two days; a day's wait lets a bad or hijacked one be pulled. */
const BROWSER_WAIT = DAY;
const BEHIND_ALERT = 2 * DAY;
const PACKAGES_EVERY = 7 * DAY;
const TRIAL_LIMITS = { time_s: 120, memory_mb: 1536, cpus: 2, disk_mb: 1024 };

/** The new version's own hash is taken before it runs, so it can't misreport it; then one of each thing browse_page asks of it. */
export const TRIAL = [
  "sha256sum bin/blood-browser && mkdir -p /work/out",
  `./bin/blood-browser markdown 'https://example.com/' --proxy "$HTTPS_PROXY" --timeout-ms 40000 --no-images`,
  // Its quotes are put there by the page's JavaScript.
  `./bin/blood-browser markdown 'https://quotes.toscrape.com/js/' --proxy "$HTTPS_PROXY" --timeout-ms 40000 --no-images`,
  `./bin/blood-browser screenshot 'https://example.com/' --proxy "$HTTPS_PROXY" --timeout-ms 40000 --format jpeg -o /work/out/page.jpg`,
  `./bin/blood-browser pdf 'https://example.com/' --proxy "$HTTPS_PROXY" --timeout-ms 40000 -o /work/out/page.pdf`,
];

/** The hash of a version that did everything asked, or why it won't be used. */
export function judgeTrial(rep: Pick<Report, "status" | "stdout" | "artifacts">, file: (name: string) => Buffer): { sha256: string } | { problem: string } {
  const sha256 = /^([0-9a-f]{64}) [ *]bin\/blood-browser$/m.exec(rep.stdout.split("\n").find((l) => /^[0-9a-f]{64} /.test(l)) ?? "")?.[1];
  if (!sha256) return { problem: "the trial didn't get as far as its hash" };
  if (rep.status !== "passed") return { problem: `its trial ended as ${rep.status}` };
  if (!/\]\(https:\/\/(www\.)?iana\.org\//.test(rep.stdout)) return { problem: "it didn't read a plain page" };
  if (!/Einstein/.test(rep.stdout)) return { problem: "it didn't run a page's JavaScript" };
  for (const [name, magic] of [["page.jpg", Buffer.from([0xff, 0xd8, 0xff])], ["page.pdf", Buffer.from("%PDF-")]] as const) {
    if (!rep.artifacts.some((a) => a.name === name) || !file(name).subarray(0, magic.length).equals(magic)) return { problem: `it didn't make a proper ${name.slice(5)}` };
  }
  return { sha256 };
}

export interface UpdateRow {
  what: string;
  current: string;
  state: "current" | "updating" | "behind" | "failed" | "not set up";
  detail?: string;
}

interface Deps {
  db: DB;
  research: Research;
  selfEdit: Pick<SelfEdit, "available" | "queue" | "result" | "shipped" | "queued">;
  alerts: Pick<Alerts, "raise" | "resolve">;
  dataDir: string;
  hostFile: string;
  now?: () => number;
  get?: typeof fetch;
}

export class Updates {
  private now: () => number;
  private last = 0;
  constructor(private d: Deps) {
    this.now = d.now ?? Date.now;
  }

  private kv<T>(key: string): T | undefined {
    try {
      return JSON.parse(kvGet(this.d.db, key) ?? "null") ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** Called every scheduler tick; does something every ten minutes at most. */
  async tick(): Promise<void> {
    if (this.now() - this.last < 10 * 60_000) return;
    this.last = this.now();
    for (const [what, step] of [["browser", () => this.browser()], ["packages", async () => this.packages()], ["check", () => this.check()]] as const)
      await step().catch((e) => log.warn("updates: a step failed", { what, error: String(e).slice(0, 300) }));
  }

  // ── The browser ───────────────────────────────────────────────────────────

  private async browser(): Promise<void> {
    const { db, research } = this.d;
    if (research.setupProblem()) return;
    const trial = this.kv<{ id: string; version: string }>("browser.trial");
    if (trial) {
      const v = research.get(trial.id);
      if (v.state !== "done" && v.state !== "lost") return;
      const r = v.state === "lost" ? { problem: v.reason } : judgeTrial(v.report, (name) => readFileSync(join(v.artifactDir, name)));
      kvSet(db, "browser.trial", "null");
      if ("sha256" in r) {
        kvSet(db, "browser.pin", JSON.stringify({ version: trial.version, sha256: r.sha256, at: this.now() }));
        kvSet(db, "browser.failed", "null");
        kvSet(db, "browser.behind", "null");
        log.info("updates: browser updated", { version: trial.version });
      } else {
        kvSet(db, "browser.failed", JSON.stringify({ version: trial.version, problem: r.problem.slice(0, 300) }));
        log.warn("updates: a browser version failed its trial", { version: trial.version, problem: r.problem.slice(0, 300) });
      }
      return;
    }
    if (this.now() - Number(kvGet(db, "browser.checked_at") ?? 0) < 12 * HOUR) return;
    kvSet(db, "browser.checked_at", String(this.now()));
    const res = await (this.d.get ?? fetch)(`https://registry.npmjs.org/${BROWSER.name}`, { headers: { "User-Agent": "mormo-updates/1.0" }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`the npm registry answered ${res.status}`);
    const { time, versions } = (await res.json()) as { time: Record<string, string>; versions: Record<string, { deprecated?: string }> };
    const old = Object.keys(versions).filter((v) => VERSION.test(v) && !versions[v]!.deprecated && this.now() - Date.parse(time[v] ?? "") >= BROWSER_WAIT);
    const latest = old.reduce((a, b) => (newer(b, a) ? b : a), "0.0.0");
    kvSet(db, "browser.seen_at", String(this.now()));
    if (!newer(latest, browserPin(db).version)) return void kvSet(db, "browser.behind", "null");
    // Since when, so a string of versions that all fail counts as one long wait.
    const since = this.kv<{ since: number }>("browser.behind")?.since ?? this.now();
    kvSet(db, "browser.behind", JSON.stringify({ since, latest }));
    const job = research.enqueue(browserSource(latest), TRIAL, "public-web", TRIAL_LIMITS, "page");
    kvSet(db, "browser.trial", JSON.stringify({ id: job.id, version: latest }));
  }

  // ── Mormo's npm packages ──────────────────────────────────────────────────

  /**
   * Once a week, or two days after the last when an advisory is out or that one changed nothing, a build with no model in it
   * updates the packages and runs every check. A routine one ships by itself (src/autoship.ts); any
   * other asks the owner, like every build.
   */
  private packages(): void {
    const { db, selfEdit } = this.d;
    if (!selfEdit.available) return;
    const last = this.kv<{ id: string; at: number }>("updates.packages");
    if (last && this.packageState(last.id).open) return;
    const since = this.now() - (last?.at ?? 0);
    // One that found nothing old enough to take costs nothing, so it looks again sooner too.
    const soon = this.host()?.results?.some((r) => r.action === "vulnerable") || (last && selfEdit.result(last.id)?.status === "no_change");
    if (since < (soon ? 2 * DAY : PACKAGES_EVERY)) return;
    const id = selfEdit.queue("Update npm packages", "The regular update of Mormo's npm packages, within their major versions. No model is involved.", { kind: "update" });
    kvSet(db, "updates.packages", JSON.stringify({ id: String(id), at: this.now() }));
  }

  /** open: still building, or built and waiting for its ship. One nobody answered in two weeks doesn't hold the next back. */
  private packageState(id: string): { open: boolean; text: string } {
    const { selfEdit } = this.d;
    const [r, s] = [selfEdit.result(id), selfEdit.shipped(id)];
    if (s) return { open: false, text: s.status === "shipped" ? "shipped" : `build #${id}: ${s.detail}` };
    if (!r || r.status === "building") return { open: selfEdit.queued().includes(id), text: `build #${id} is under way` };
    if (r.status === "ready") return { open: this.now() - (r.finished_at ?? 0) * 1000 < 14 * DAY, text: `build #${id} is ready and ${(this.kv<{ id: string }>("autoship.waiting"))?.id === id ? "ships tonight" : "waits for your OK to ship"}` };
    return { open: false, text: r.status === "no_change" ? "nothing to update" : `build #${id} failed` };
  }

  // ── What's current ────────────────────────────────────────────────────────

  private host(): UpdateStatus | undefined {
    try {
      return JSON.parse(readFileSync(this.d.hostFile, "utf8")) as UpdateStatus;
    } catch {
      return undefined;
    }
  }

  status(): UpdateRow[] {
    const { db } = this.d;
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const rows: UpdateRow[] = [];
    const host = this.host();
    if (!host) rows.push({ what: "Server software", current: "", state: "not set up", detail: "The host updater hasn't reported." });
    for (const r of host?.results ?? [])
      rows.push({ what: r.component, current: r.current, state: r.action === "failed" || r.action === "vulnerable" ? "failed" : r.action === "held" ? "behind" : "current", detail: [r.latest && r.latest !== r.current ? `latest ${r.latest}` : "", r.detail].filter(Boolean).join("; ") || undefined });
    if (host) rows.push({ what: "Debian packages", current: host.unattended?.last_run ? `checked ${day(host.unattended.last_run * 1000)}` : "", state: host.unattended?.errors.length ? "failed" : "current", detail: host.reboot_required_since ? "a reboot is waiting" : undefined });

    const behind = this.kv<{ since: number; latest: string }>("browser.behind");
    const failed = this.kv<{ version: string; problem: string }>("browser.failed");
    rows.push({ what: "blood-browser", current: browserPin(db).version, state: this.kv("browser.trial") ? "updating" : behind ? "behind" : "current", detail: behind ? `latest ${behind.latest}${failed ? `; ${failed.version} wasn't used: ${failed.problem}` : ""}` : undefined });

    const pk = this.kv<{ id: string; at: number }>("updates.packages");
    const st = pk && this.packageState(pk.id);
    rows.push({ what: "Mormo's npm packages", current: pk ? `last update build ${day(pk.at)}` : "", state: !pk ? "not set up" : st!.open ? "updating" : /failed|build #/.test(st!.text) ? "failed" : "current", detail: st?.text });

    const data = readManifest(this.d.dataDir);
    for (const name of Object.keys(DATASETS) as DatasetName[]) {
      const m = data[name];
      const late = m?.at !== undefined && this.now() - m.at > (DATASETS[name].every_days + 3) * DAY;
      rows.push({ what: DATASETS[name].label, current: m?.at ? `from ${day(m.at)}` : "", state: !m ? "not set up" : m.error ? "failed" : late ? "behind" : "current", detail: m?.error ?? (m?.rows ? `${m.rows.toLocaleString("en-US")} entries, refreshed every ${DATASETS[name].every_days} days` : undefined) });
    }
    return rows;
  }

  /** Alerts for what this file keeps; the host updater's own come from src/alerts/health.ts. */
  private async check(): Promise<void> {
    const { db, alerts } = this.d;
    const raise = (key: string, title: string, detail: string) => alerts.raise({ source: "updates", key, severity: "notify", title, detail });
    const behind = this.kv<{ since: number; latest: string }>("browser.behind");
    const failed = this.kv<{ version: string; problem: string }>("browser.failed");
    if (behind && this.now() - behind.since > BEHIND_ALERT) await raise("browser-behind", "The browser is behind on updates", `It's on ${browserPin(db).version} and ${behind.latest} is out.${failed ? ` ${failed.version} wasn't used: ${failed.problem}.` : ""}`);
    else alerts.resolve("browser-behind");
    const seen = Number(kvGet(db, "browser.seen_at") ?? 0);
    if (seen && this.now() - seen > BEHIND_ALERT) await raise("browser-unchecked", "Browser updates can't be checked", "The npm registry hasn't answered for over two days.");
    else alerts.resolve("browser-unchecked");
    const data = readManifest(this.d.dataDir);
    for (const name of Object.keys(DATASETS) as DatasetName[]) {
      const m = data[name];
      const age = m?.at === undefined ? undefined : (this.now() - m.at) / DAY;
      // One failed night is retried by itself; this is for data that has really gone old, or never came.
      if (m && (age === undefined ? !!m.error : age > DATASETS[name].every_days + 3)) await raise(`data-stale:${name}`, `${DATASETS[name].label} is out of date`, `${age === undefined ? "It has never been built" : `It's ${Math.floor(age)} days old`}.${m.error ? ` The last try failed: ${m.error}` : " The data worker hasn't run: check mormo-data.timer."}`);
      else alerts.resolve(`data-stale:${name}`);
    }
  }
}
