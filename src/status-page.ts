import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { swapIn } from "./sites.js";
import { kvGet, type DB } from "./db.js";
import { dur, type Fleet, type FleetStatus } from "./fleet.js";
import type { SelfEdit } from "./selfedit.js";
import { timedOut } from "./changes.js";
import { archived, interrupted } from "./shipqueue.js";
import { getMode } from "./agent/mode.js";
import { formatTime } from "./time.js";

// The public status page: public-mormo.pasiphae.io/status/, rewritten by code about once a
// minute with no approval. That is only safe because what it shows is an allowlist: build
// numbers, a fixed title, build states and times, environment names with up/degraded/down and
// 24h uptime, and Mormo's mode. Nothing free-text from a build, a check or the owner (titles,
// summaries, details, errors) is ever read into StatusData, so it can't leak onto the page.
// Times are UTC only (formatTime's UTC-only mode): the owner's local city stays off a public page.

export const STATUS_SITE = "status";
// Marks the page as ours, so disabling it never deletes a site the owner published as "status".
const MARKER = '<meta name="generator" content="mormo-status">';

export type BuildState = "queued" | "building" | "ready" | "shipping" | "shipped" | "failed";
const RUNNING: BuildState[] = ["queued", "building", "shipping"];

export interface StatusData {
  at: number;
  builds: { id: number; state: BuildState; elapsed_ms: number | null }[];
  envs: { name: string; status: "up" | "degraded" | "down" | null; uptime_pct: number | null }[];
  mode: "standard" | "smart" | "fast";
}

/** Builder and shipper times are seconds or milliseconds; make them milliseconds. */
const ms = (t: number | undefined): number | undefined => (t ? (t < 1e12 ? t * 1000 : t) : undefined);

export function buildRows(db: DB, se: Pick<SelfEdit, "result" | "shipped">, jobsDir: string, now: number): StatusData["builds"] {
  const ids = (db.prepare("SELECT key FROM kv WHERE key LIKE 'selfedit.job.%'").all() as { key: string }[])
    .map((r) => Number(r.key.slice(13)))
    .filter((n) => Number.isInteger(n) && n > 0)
    // Mormo's own only: what else is being built, and for whom, is nobody's business.
    .filter((n) => (JSON.parse(kvGet(db, `selfedit.job.${n}`) ?? "{}") as { project?: string }).project === undefined)
    .filter((n) => !archived(db, n))
    .sort((a, b) => b - a)
    // Anything older than this is long finished (a hung build is failed after an hour).
    .slice(0, 60);
  const rows = ids.map((id) => {
    const queuedAt = ms((JSON.parse(kvGet(db, `selfedit.job.${id}`) ?? "{}") as { queued_at?: number }).queued_at);
    const r = se.result(String(id));
    const s = se.shipped(String(id));
    let state: BuildState;
    let end: number | undefined;
    if (s) {
      state = s.status === "shipped" ? "shipped" : "failed";
      end = ms(s.at);
    } else if (!r) state = existsSync(join(jobsDir, "queue", `${id}.json`)) ? "queued" : "failed";
    else if (r.status === "building" && (timedOut(db, id) || interrupted(db, id))) {
      // The watcher gave up on it (src/changes.ts), or startup found it dead (src/shipqueue.ts): failed, as of then.
      state = "failed";
      end = Number(kvGet(db, `selfedit.timed_out.${id}`) || kvGet(db, `selfedit.interrupted.${id}`)) || undefined;
    } else if (r.status === "building") state = "building";
    else if (r.status === "ready") state = existsSync(join(jobsDir, "approved", `${id}.json`)) ? "shipping" : "ready";
    else state = "failed";
    if (!s && r && r.status !== "building") end = ms(r.finished_at);
    const start = queuedAt ?? ms(r?.started_at);
    const elapsed_ms = start ? Math.max(0, (RUNNING.includes(state) ? now : (end ?? now)) - start) : null;
    return { id, state, elapsed_ms };
  });
  return [...rows.filter((r) => RUNNING.includes(r.state)), ...rows.filter((r) => !RUNNING.includes(r.state)).slice(0, 15)];
}

export function envRows(db: DB, fleet: Pick<Fleet, "checks" | "history">, now: number): StatusData["envs"] {
  return fleet.checks.map((c) => {
    const name = c.target.name;
    const latest = db.prepare("SELECT status FROM fleet_checks WHERE target = ? AND status != 'unknown' ORDER BY at DESC, id DESC LIMIT 1").get(name) as { status: FleetStatus } | undefined;
    const st = latest?.status;
    return { name, status: st === "up" || st === "degraded" || st === "down" ? st : null, uptime_pct: fleet.history(name, now - 86400_000, now).uptime_pct };
  });
}

export function collect(db: DB, se: Pick<SelfEdit, "result" | "shipped" | "available"> | undefined, jobsDir: string, fleet: Pick<Fleet, "checks" | "history">, now: number): StatusData {
  return { at: now, builds: se?.available ? buildRows(db, se, jobsDir, now) : [], envs: envRows(db, fleet, now), mode: getMode(db, now).mode };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function render(d: StatusData): string {
  const builds = d.builds.length
    ? d.builds.map((b) => `<tr><td>#${b.id}</td><td>Code change</td><td class="${b.state}">${b.state}</td><td>${b.elapsed_ms === null ? "–" : dur(b.elapsed_ms)}</td></tr>`).join("\n")
    : `<tr><td colspan="4">No builds yet.</td></tr>`;
  const envs = d.envs
    .map((e) => `<tr><td>${esc(e.name)}</td><td class="${e.status ?? "none"}">${e.status ?? "no data"}</td><td>${e.uptime_pct === null ? "–" : `${e.uptime_pct}%`}</td></tr>`)
    .join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="30">
${MARKER}
<title>Mormo status</title>
<style>
:root{color-scheme:light dark;--fg:#1a1a1a;--bg:#fff;--mute:#666;--line:#ddd;--ok:#1a7f37;--warn:#9a6700;--bad:#cf222e}
@media (prefers-color-scheme:dark){:root{--fg:#e6e6e6;--bg:#111;--mute:#999;--line:#333;--ok:#3fb950;--warn:#d29922;--bad:#f85149}}
body{font:15px/1.5 system-ui,sans-serif;color:var(--fg);background:var(--bg);max-width:42rem;margin:2rem auto;padding:0 1rem}
h1{font-size:1.3rem}h2{font-size:1rem;margin-top:2rem}p{color:var(--mute)}
table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.3rem .5rem;border-bottom:1px solid var(--line)}th{color:var(--mute);font-weight:500}
.up,.shipped,.ready{color:var(--ok)}.degraded,.building,.queued,.shipping{color:var(--warn)}.down,.failed{color:var(--bad)}
</style></head><body>
<h1>Mormo status</h1>
<p>Mode: ${d.mode}. Updated ${formatTime(d.at, "UTC")}.</p>
<h2>Environments</h2>
<table><tr><th>Name</th><th>Status</th><th>24h uptime</th></tr>
${envs}
</table>
<h2>Builds</h2>
<table><tr><th>Build</th><th>Title</th><th>State</th><th>Elapsed</th></tr>
${builds}
</table>
</body></html>
`;
}

/**
 * Write the page as the public site "status" (<sites>/public/status/index.html), exactly the way
 * site_publish and site_go_public do: staged outside the web root, made readable by Caddy, and
 * swapped in. Writing the file directly left it 0600 in a 0700 directory (Mormo's umask), which
 * Caddy can't read: the page was a 403.
 */
export function writeStatusPage(sitesDir: string, html: string): void {
  const stage = join(sitesDir, ".staging", `${STATUS_SITE}-${randomBytes(6).toString("hex")}`);
  mkdirSync(stage);
  try {
    writeFileSync(join(stage, "index.html"), html);
    swapIn(sitesDir, stage, "public", STATUS_SITE);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** Disabled: take the page down, but only if it's the one this job wrote. */
export function removeStatusPage(sitesDir: string): void {
  const dir = join(sitesDir, "public", STATUS_SITE);
  const f = join(dir, "index.html");
  if (existsSync(f) && readFileSync(f, "utf8").includes(MARKER)) rmSync(dir, { recursive: true, force: true });
}
