import type { IncomingMessage, ServerResponse } from "node:http";
import type { DB } from "./db.js";
import { kvGet } from "./db.js";
import { escapeHtml, tailnetPeer, type Pages } from "./pages.js";
import { log, recentLogs, type Level, type LogLine } from "./log.js";
import type { Jobs, JobView, TurnTracker } from "./live.js";
import type { PendingAction } from "./agent/actions.js";
import type { BuildResult, SelfEdit } from "./selfedit.js";
import { dur, type Fleet } from "./fleet.js";
import { queryActivity } from "./activity.js";
import { dayStart } from "./usage.js";
import { formatLocal } from "./time.js";
import { recentLegal } from "./agent/legal.js";
import type { Magnets } from "./magnet.js";
import { timedOut } from "./changes.js";

// The ops page: what Mormo is doing right now, on the tailnet pages server at a signed link
// (/ops), read-only. It reloads itself every 5 s with a meta refresh, so the pages server's
// script-free CSP stays as it is and nothing loads from anywhere else.
//
// It shows names, states, timings and counts, never content: no approval codes, no message or
// mail text, no task results (only whether a run texted the owner), and the log tail keeps
// event names and an allow-list of plain fields, with anything secret-shaped scrubbed out.
// Every section is built on its own, so one broken subsystem shows "unknown" and the rest loads.

export const OPS_REFRESH_S = 5;

export const opsLink = (pages: Pick<Pages, "signedLink">) => pages.signedLink("/ops");

// ── Private-host check ────────────────────────────────────────────────────────

/**
 * On top of the pages server's own tailnet-peer check: the request must name the private host
 * (mormo.pasiphae.io, or the server's tailnet or loopback address directly) and must not have
 * been forwarded for anyone off the tailnet. So if a public name (public-mormo, share, a
 * Cloudflare-proxied host) were ever pointed at this server, the page still isn't served there.
 */
export function privateRequest(req: Pick<IncomingMessage, "headers" | "socket">, baseUrl: string): boolean {
  if (!tailnetPeer(req.socket?.remoteAddress ?? "")) return false;
  const h = req.headers;
  // Cloudflare adds these to everything it proxies: the request came in from the internet.
  if (h["cf-connecting-ip"] || h["cf-ray"] || h["true-client-ip"]) return false;
  const forwarded = [h["x-forwarded-for"], h["x-real-ip"]].flat().filter((v): v is string => !!v).flatMap((v) => v.split(","));
  if (forwarded.some((ip) => !tailnetPeer(ip.trim()))) return false;
  let want: string;
  try {
    want = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  const hostOk = (v: string) => {
    const host = v.trim().toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    return host === want || host === "localhost" || tailnetPeer(host);
  };
  const hosts = [h.host, h["x-forwarded-host"]].flat().filter((v): v is string => v !== undefined);
  return hosts.length > 0 && hosts.every((v) => v.split(",").every(hostOk));
}

// ── Log redaction ─────────────────────────────────────────────────────────────

/** Fields whose string values are names Mormo's own code chose (a tool, an account, a status), never content. */
const SAFE_FIELDS = new Set(["tool", "account", "channel", "calendar", "kind", "mode", "model", "speed", "stop", "status", "stage", "target", "host", "port", "reason", "why", "source", "severity", "service", "failed", "used", "section", "mail", "calendars", "tasks"]);
/** Free text that's useful for ops (an error), shown only scrubbed and cut short. */
const TEXT_FIELDS = new Set(["error"]);

/** Remove anything shaped like a secret or a personal identifier from a line of text. */
export function scrub(s: string): string {
  return s
    .replace(/-----BEGIN [^-]+-----[\s\S]*?(-----END [^-]+-----|$)/g, "[key]")
    .replace(/\b(Bearer|Basic)\s+[^\s,;"']+/gi, "$1 [redacted]")
    .replace(/\b(sk-ant-[\w-]+|sk-[\w-]{16,}|xox[abprs]-[\w-]+|gh[pousr]_\w{16,}|github_pat_\w+|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|ya29\.[\w.-]+)/g, "[secret]")
    .replace(/([?&;]\s*(?:key|k|token|access_token|refresh_token|api_key|apikey|sig|signature|code|password|passwd|secret|auth)=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/\b((?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*)[^\s,;"']+/gi, "$1[redacted]")
    .replace(/\(code [A-Z0-9]{4}\)|\b(yes|no) [ACDEFHJKMNPRTVWXY3479]{4}\b/g, "[approval code]")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
    .replace(/\+?\d[\d ().-]{7,}\d/g, (m) => (m.replace(/\D/g, "").length >= 9 ? "[number]" : m))
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? "[redacted]" : m));
}

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export interface SafeLogLine {
  t: string;
  level: Level;
  msg: string;
  fields: [string, string][];
}

/**
 * A log line as the page shows it: the event name scrubbed, numbers and booleans as they are,
 * strings only for allow-listed fields, everything else "[redacted]". journald keeps the full
 * line; this is the copy that leaves the process.
 */
export function redactLog(l: LogLine): SafeLogLine {
  const fields: [string, string][] = [];
  for (const [k, v] of Object.entries(l.fields ?? {})) {
    let out: string;
    if (typeof v === "number" || typeof v === "boolean" || v === null) out = String(v);
    else if (typeof v === "string" && TEXT_FIELDS.has(k)) out = cut(scrub(v), 160);
    else if (typeof v === "string" && SAFE_FIELDS.has(k)) out = cut(scrub(v), 80);
    else if (Array.isArray(v) && SAFE_FIELDS.has(k) && v.every((x) => typeof x === "string" || typeof x === "number")) out = cut(scrub(v.join(", ")), 120);
    else out = "[redacted]";
    fields.push([k, out]);
  }
  return { t: l.t, level: l.level, msg: cut(scrub(l.msg), 160), fields };
}

const LEVELS: Level[] = ["debug", "info", "warn", "error"];

/** The newest `max` lines at or above `min`, redacted. */
export function logTail(lines: LogLine[], min: Level = "debug", max = 200): SafeLogLine[] {
  const floor = LEVELS.indexOf(min);
  return lines.filter((l) => LEVELS.indexOf(l.level) >= floor).slice(-max).map(redactLog);
}

// ── Snapshot ──────────────────────────────────────────────────────────────────

/** The #23 trading bot's state, when one is installed; the panel is hidden otherwise. */
export interface TradingPanel {
  state: "running" | "paused" | "stopped";
  equity_usd?: number;
  position?: string;
  pnl_usd?: number;
  last_trade?: { at: number; summary: string };
  loss_limit_headroom_usd?: number;
}

export interface OpsDeps {
  db: DB;
  tz: string;
  baseUrl: string;
  started: number;
  version: () => string;
  mode: () => { mode: string; model: string; speed: string; until: number | null };
  live: Pick<TurnTracker, "view">;
  pending: (now: number) => PendingAction[];
  jobs: Pick<Jobs, "list">;
  selfEdit?: Pick<SelfEdit, "available" | "jobs" | "result" | "log">;
  changeLink?: (id: string) => string;
  /** The signed link to the list of every self-edit (the table here shows the recent ones). */
  changesIndex?: () => string;
  fleet?: Pick<Fleet, "checkAll" | "checks" | "nextPoll">;
  trading?: () => TradingPanel | undefined;
  /** Torrent fetch, when set up: VPN, disk use, active jobs. */
  torrents?: () => ReturnType<Magnets["opsView"]>;
  logs?: () => LogLine[];
  /** The portal user a request's session belongs to (src/portal.ts), for the limited view. */
  guest?: (req: IncomingMessage) => string | undefined;
}

type Section<T> = { ok: true; v: T } | { ok: false };

function section<T>(name: string, fn: () => T): Section<T> {
  try {
    return { ok: true, v: fn() };
  } catch (e) {
    log.warn("ops: section unavailable", { section: name, error: String(e) });
    return { ok: false };
  }
}

/** Build results tell time in seconds or milliseconds; the page wants milliseconds. */
const msOf = (t: number | undefined) => (t === undefined ? undefined : t < 1e12 ? t * 1000 : t);

/** Which builder log is being written at a stage. */
function stageLog(stage: string | undefined): "test" | "typecheck" | "eval" | "claude" {
  if (/test/i.test(stage ?? "")) return "test";
  if (/typecheck|tsc/i.test(stage ?? "")) return "typecheck";
  if (/eval/i.test(stage ?? "")) return "eval";
  return "claude";
}

interface HostRow {
  name: string;
  label: string;
  status: string;
  details: string;
}

/** Holds slow or heavy reads between page loads, so a phone left open costs little. */
export class Ops {
  private host?: { at: number; rows: HostRow[] };
  private hostRunning = false;
  private edits?: { at: number; v: ReturnType<Ops["readEdits"]> };

  constructor(private d: OpsDeps, private now: () => number = Date.now) {}

  /**
   * Host, Mormo and Ethereum node from fleet_status's own checks, refreshed in the background
   * at most once a minute; the page shows the last result and never waits on a check.
   */
  private hostRows(): { at: number; rows: HostRow[] } | undefined {
    const fleet = this.d.fleet;
    if (fleet && !this.hostRunning && (!this.host || this.now() - this.host.at > 60_000)) {
      this.hostRunning = true;
      fleet
        .checkAll((c) => c.target.kind === "host" || c.target.kind === "mormo" || c.target.kind === "eth")
        .then((r) => (this.host = { at: this.now(), rows: r.map((x) => ({ name: x.name, label: x.label, status: x.status, details: x.details })) }))
        .catch((e) => log.warn("ops: host checks failed", { error: String(e) }))
        .finally(() => (this.hostRunning = false));
    }
    return this.host;
  }

  private readEdits() {
    const se = this.d.selfEdit;
    if (!se?.available) return undefined;
    const now = this.now();
    const list = se.jobs().slice(0, 10);
    return list.map((j) => {
      // A build the watcher timed out isn't building any more, whatever its result file says.
      if (j.status === "building" && timedOut(this.d.db, j.id)) j = { ...j, status: "timed_out" };
      const r: BuildResult | undefined = j.status === "building" ? se.result(j.id) : undefined;
      const started = msOf(r?.started_at) ?? (Number(kvGet(this.d.db, `selfedit.started.${j.id}`)) || undefined);
      const tail = r
        ? se
            .log(j.id, stageLog(r.stage))
            .split("\n")
            .filter((l) => l.trim())
            .slice(-15)
            .map((l) => cut(scrub(l), 240))
        : [];
      return { id: j.id, title: j.title, status: j.ship ?? j.status, stage: r?.stage, elapsed: started ? now - started : undefined, tail };
    });
  }

  private selfEdits() {
    if (!this.edits || this.now() - this.edits.at > 10_000) this.edits = { at: this.now(), v: this.readEdits() };
    return this.edits.v;
  }

  /** Jovitrack has no loop of its own: its row is the fleet's latest check of it. */
  private jovitrackJob(): JobView | undefined {
    const fleet = this.d.fleet;
    const t = fleet?.checks.find((c) => c.target.kind === "jovitrack");
    if (!fleet || !t) return undefined;
    const r = this.d.db.prepare("SELECT at, status, detail FROM fleet_checks WHERE target = ? ORDER BY at DESC, id DESC LIMIT 1").get(t.target.name) as
      | { at: number; status: string; detail: string }
      | undefined;
    const bad = r?.status === "down" || r?.status === "degraded";
    return {
      name: "jovitrack",
      label: "Jovitrack (fleet check)",
      state: bad ? "erroring" : "idle",
      running: 0,
      last_run: r?.at ?? null,
      next_run: fleet.nextPoll,
      last_error: bad ? { at: r!.at, message: r!.detail } : null,
    };
  }

  snapshot() {
    const { db, tz } = this.d;
    const now = this.now();
    return {
      now,
      agent: section("agent", () => ({ ...this.d.live.view(), mode: this.d.mode() })),
      jobs: section("jobs", () => {
        const j = this.d.jobs.list();
        const jt = this.jovitrackJob();
        return jt ? [...j, jt] : j;
      }),
      edits: section("self-edits", () => this.selfEdits()),
      tasks: section("tasks", () => {
        const rows = db
          .prepare(
            `SELECT t.id, t.kind, t.title, t.next_run, t.last_run, t.last_result, t.failures, COALESCE(c.cost, 0) AS cost
             FROM tasks t LEFT JOIN (SELECT task_id, SUM(cost) AS cost FROM task_runs GROUP BY task_id) c ON c.task_id = t.id
             WHERE t.status = 'active' ORDER BY t.next_run LIMIT 50`,
          )
          .all() as { id: number; kind: string; title: string; next_run: number; last_run: number | null; last_result: string | null; failures: number; cost: number }[];
        // The result itself can carry mail and other private text; the page only says what kind of outcome it was.
        return rows.map(({ last_result, ...r }) => ({
          ...r,
          result: r.failures ? `failing (${r.failures} in a row)` : !r.last_run ? "not run yet" : r.kind === "watch" ? "checked" : !last_result || /^NOTHING\.?$/i.test(last_result.trim()) ? "nothing to report" : "texted the owner",
        }));
      }),
      reminders: section("reminders", () => db.prepare("SELECT id, text, due_at, repeat FROM reminders WHERE status = 'pending' ORDER BY due_at LIMIT 20").all() as { id: number; text: string; due_at: number; repeat: string | null }[]),
      approvals: section("approvals", () => ({
        // The type and the first line only, with any code taken out: approving stays in the chat.
        pending: this.d.pending(now).map((a) => ({ type: a.tool, summary: cut(scrub(a.summary.split("\n")[0] ?? ""), 140) })),
        recent: queryActivity(db, { max: 10 }).map((r) => ({ at: r.at, type: r.type, outcome: r.outcome, summary: cut(r.summary, 140) })),
      })),
      // The legal check's non-allow results. The reason is the check's own one line, scrubbed like the rest.
      legal: section("legal", () => recentLegal(db, 20).map((r) => ({ ...r, reason: cut(scrub(r.reason), 160) }))),
      trading: section("trading", () => this.d.trading?.()),
      torrents: section("torrents", () => this.d.torrents?.()),
      spend: section("spend", () => {
        const q = (since: number) => db.prepare("SELECT kind, SUM(cost) AS usd, COUNT(*) AS calls FROM usage WHERE at >= ? GROUP BY kind ORDER BY usd DESC").all(since) as { kind: string; usd: number; calls: number }[];
        return { today: q(dayStart(now, tz)), week: q(now - 7 * 86400_000) };
      }),
      host: section("host", () => ({ uptime: now - this.d.started, version: this.d.version(), checks: this.hostRows() })),
    };
  }

  page(sp: URLSearchParams): string {
    const s = this.snapshot();
    const level = (LEVELS as string[]).includes(sp.get("level") ?? "") ? (sp.get("level") as Level) : "info";
    const logs = section("logs", () => logTail((this.d.logs ?? recentLogs)(), level, 200));
    return renderOps(s, logs, { tz: this.d.tz, level, refresh: sp.get("refresh") !== "0", key: sp.get("k") ?? "", changeLink: this.d.changeLink, changesIndex: this.d.changesIndex });
  }

  /**
   * What a portal user sees: the trading bot, host health and build status, and nothing else.
   * Only these sections are even read, so there's nothing private to leave out at render time.
   * Builds show number, state, stage and time, without titles (the owner's words) or log tails.
   */
  guestSnapshot() {
    return {
      now: this.now(),
      trading: section("trading", () => this.d.trading?.()),
      host: section("host", () => ({ uptime: this.now() - this.d.started, version: this.d.version(), checks: this.hostRows() })),
      builds: section("self-edits", () => this.selfEdits()?.map((x) => ({ id: x.id, status: x.status, stage: x.stage, elapsed: x.elapsed }))),
    };
  }

  /** Route for /ops on the tailnet pages server: the private host, then the signed link or a portal session. */
  route(pages: Pick<Pages, "checkSigned">) {
    return async (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
      if (!privateRequest(req, this.d.baseUrl)) res.writeHead(403, headers).end();
      else if (!/^\/ops\/?$/.test(url.pathname)) res.writeHead(404, headers).end("not found\n");
      else if (pages.checkSigned("/ops", url.searchParams.get("k"))) {
        res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" }).end(this.page(url.searchParams));
      } else {
        const user = this.d.guest?.(req);
        if (!user) res.writeHead(404, headers).end("not found\n");
        else res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" }).end(renderGuestOps(this.guestSnapshot(), { tz: this.d.tz, user, refresh: url.searchParams.get("refresh") !== "0" }));
      }
      return true;
    };
  }
}

// ── Rendering ─────────────────────────────────────────────────────────────────

const e = (v: unknown) => escapeHtml(String(v ?? ""));
const usd = (n: number) => `$${n.toFixed(2)}`;
const span = (ms: number) => (ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))}s` : dur(ms));
const UNKNOWN = `<p class="unk">unknown</p>`;

function rel(at: number | null | undefined, now: number, tz: string): string {
  if (!at) return "—";
  const text = at > now ? `in ${span(at - now)}` : `${span(now - at)} ago`;
  return `<span title="${e(formatLocal(at, tz))}">${text}</span>`;
}

const pill = (state: string) => `<b class="p p-${e(state.replace(/[^a-z]/gi, ""))}">${e(state)}</b>`;
// Each cell carries its column name, so on a phone the CSS below can label each value inline.
// Cells stay on one line except the free-text column `wide` (default: the last), which takes the
// remaining width and wraps; otherwise the browser squeezes short columns until words split.
const table = (head: string[], rows: string[][], wide = head.length - 1) =>
  rows.length
    ? `<table><thead><tr>${head.map((h) => `<th>${e(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td${i === wide ? ` class="w"` : ""} data-label="${e(head[i])}">${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`
    : `<p class="meta">none</p>`;

// After the brief design, like the app (src/app.ts): warm paper, dark when the device is, sans
// body, small mono labels. Below 700px (a phone) a table row becomes one wrapping line of cells,
// each after a small mono label, with the free-text cell taking what's left: a row is two or
// three short lines, not one line per column. Log boxes wrap instead of scrolling sideways, and
// links get 40px tap targets; wider screens keep the table layout.
// Pills and headers never wrap: body's overflow-wrap:anywhere would otherwise let a table column
// shrink to one letter. Only the wide (free-text) cell breaks long unbroken strings like URLs.
const CSS = `:root{--paper:#f7f3ec;--ink:#2b2722;--muted:#8a8073;--rule:#e3dbcf;--card:#fffdf8;--accent:#a0522d}
*{box-sizing:border-box}body{font:14px/1.45 -apple-system,system-ui,sans-serif;max-width:60rem;margin:.6rem auto;padding:0 .6rem;color:var(--ink,#2b2722);background:var(--paper,#f7f3ec);overflow-wrap:anywhere}
h1{font-size:1.15rem;margin:.2rem 0}h2{font:600 .7rem/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.06em;text-transform:uppercase;color:var(--muted,#8a8073);margin:1rem 0 .25rem;padding-bottom:.15rem;border-bottom:1px solid var(--rule,#e3dbcf)}a{color:var(--accent,#a0522d)}
table{border-collapse:collapse;width:100%}td,th{padding:.15rem .35rem;text-align:left;vertical-align:top;border-bottom:1px solid var(--rule,#e3dbcf);white-space:nowrap;overflow-wrap:normal}th{font:600 .68rem ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.04em;text-transform:uppercase;color:var(--muted,#8a8073)}
td.w{width:100%;white-space:normal;overflow-wrap:anywhere}
.meta{color:var(--muted,#8a8073);font-size:.8rem}.unk{color:#a15c00}p{margin:.3rem 0}code{font-size:.85em}pre{font:12px/1.35 ui-monospace,monospace;overflow:auto;max-height:22rem;padding:.4rem;background:var(--card,#fffdf8);border:1px solid var(--rule,#e3dbcf);border-radius:4px;margin:.3rem 0}
.p{display:inline-block;padding:0 .4rem;border-radius:1rem;font:500 .7rem/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--rule,#e3dbcf);white-space:nowrap;overflow-wrap:normal}.p-running,.p-building,.p-up,.p-ok,.p-completed,.p-shipped{background:#d1f0d9;color:#0f5132}
.p-erroring,.p-error,.p-block,.p-down,.p-failed,.p-timedout,.p-refused,.p-rolledback{background:#f8d7da;color:#842029}.p-degraded,.p-warn,.p-paused,.p-unknown,.p-expired,.p-denied{background:#fff3cd;color:#664d03}
.l-warn{color:#a15c00}.l-error{color:#c0392b}.l-debug{color:var(--muted,#8a8073)}nav a{margin-right:.6rem}html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
@media(max-width:700px){body{padding:0 .5rem}table,thead,tbody{display:block;width:100%;max-width:100%}thead{display:none}tr{display:flex;flex-wrap:wrap;align-items:baseline;gap:.1rem .75rem;padding:.3rem 0;border-bottom:1px solid var(--rule,#e3dbcf)}
td{display:inline;padding:0;border:0;white-space:normal;overflow-wrap:anywhere}td.w{flex:1 1 12rem;min-width:0}td::before{content:attr(data-label);margin-right:.3rem;font:500 .62rem ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.04em;text-transform:uppercase;color:var(--muted,#8a8073);white-space:nowrap}
pre{font-size:13px;white-space:pre-wrap;overflow-wrap:anywhere;overflow-x:hidden;overflow-y:auto;max-width:100%}
a,nav b{display:inline-flex;align-items:center;min-height:40px}summary{min-height:40px;line-height:40px}}
@media(prefers-color-scheme:dark){:root{--paper:#1b1916;--ink:#ebe5da;--muted:#9a9183;--rule:#3a352e;--card:#24211d;--accent:#e0a07a}.p-running,.p-building,.p-up,.p-ok,.p-completed,.p-shipped{background:#0f3d22;color:#a6e9bc}.p-erroring,.p-error,.p-block,.p-down,.p-failed,.p-timedout,.p-refused,.p-rolledback{background:#4a1418;color:#f5b7bd}.p-degraded,.p-warn,.p-paused,.p-unknown,.p-expired,.p-denied{background:#4a3b0a;color:#ffe08a}}`;

type Snapshot = ReturnType<Ops["snapshot"]>;

export function renderOps(
  s: Snapshot,
  logs: Section<SafeLogLine[]>,
  o: { tz: string; level: Level; refresh: boolean; key: string; changeLink?: (id: string) => string; changesIndex?: () => string },
): string {
  const { now } = s;
  const tz = o.tz;
  const href = (p: Record<string, string>) => {
    const q = new URLSearchParams({ k: o.key, level: o.level, ...(o.refresh ? {} : { refresh: "0" }), ...p });
    return e(`?${q}`);
  };
  const parts: string[] = [];

  // Agent
  parts.push(`<h2>Agent</h2>`);
  if (!s.agent.ok) parts.push(UNKNOWN);
  else {
    const a = s.agent.v;
    const turn = a.turns.length ? a.turns.map((t) => `${pill("running")} ${e(t.kind)} turn, ${span(now - t.started)}`).join("<br>") : `${pill("idle")} no turn running`;
    const tool = a.current.length ? a.current.map((c) => `<code>${e(c.tool)}</code> for ${span(now - c.started)}`).join(", ") : "none";
    parts.push(
      `<p>${turn}<br>Tool call now: ${tool}<br>Mode: <b>${e(a.mode.mode)}</b> <span class="meta">(${e(a.mode.model)}, ${e(a.mode.speed)}${a.mode.until ? `, until ${e(formatLocal(a.mode.until, tz))}` : ""})</span></p>`,
      `<details><summary>Last ${a.recent.length} tool calls</summary>${table(
        ["when", "tool", "result", "ms"],
        a.recent.map((c) => [rel(c.at, now, tz), `<code>${e(c.tool)}</code>`, pill(c.ok ? "ok" : "error"), e(c.ms)]),
      )}</details>`,
    );
  }

  // Jobs
  parts.push(`<h2>Loops and workers</h2>`);
  parts.push(
    s.jobs.ok
      ? table(
          ["job", "state", "last run", "next run", "last error"],
          s.jobs.v.map((j) => [
            e(j.label),
            pill(j.state) + (j.running > 1 ? ` ×${j.running}` : ""),
            rel(j.last_run, now, tz),
            rel(j.next_run, now, tz),
            j.last_error ? `${rel(j.last_error.at, now, tz)}: <span class="meta">${e(cut(scrub(j.last_error.message), 160))}</span>` : "—",
          ]),
        )
      : UNKNOWN,
  );

  // Self-edits
  parts.push(`<h2>Self-edits</h2>`);
  if (!s.edits.ok) parts.push(UNKNOWN);
  else if (!s.edits.v) parts.push(`<p class="meta">the self-edit pipeline isn't set up on this server</p>`);
  else {
    for (const b of s.edits.v.filter((x) => x.status === "building"))
      parts.push(`<p><b>#${e(b.id)}</b> ${e(b.title)} ${pill("building")}${b.stage ? ` ${e(b.stage)}` : ""}, ${b.elapsed !== undefined ? span(b.elapsed) : "time unknown"}</p><pre>${e(b.tail.join("\n") || "(no log yet)")}</pre>`);
    parts.push(
      table(
        ["#", "title", "status"],
        s.edits.v.map((x) => [o.changeLink ? `<a href="${e(o.changeLink(x.id))}">${e(x.id)}</a>` : e(x.id), e(x.title), pill(x.status.replace("_", " "))]),
        1,
      ),
    );
    if (o.changesIndex) parts.push(`<p><a href="${e(o.changesIndex())}">All self-edits →</a></p>`);
  }

  // Tasks, watches, reminders
  parts.push(`<h2>Standing tasks and watches</h2>`);
  parts.push(
    s.tasks.ok
      ? table(
          ["#", "task", "next run", "last run", "result", "cost"],
          s.tasks.v.map((t) => [e(t.id), `${e(t.kind === "watch" ? "👁 " : "")}${e(cut(t.title, 80))}`, rel(t.next_run < 8e15 ? t.next_run : null, now, tz), rel(t.last_run, now, tz), e(t.result), t.kind === "agent" ? usd(t.cost) : "—"]),
          1,
        )
      : UNKNOWN,
  );
  parts.push(`<h2>Pending reminders</h2>`);
  parts.push(s.reminders.ok ? table(["due", "reminder"], s.reminders.v.map((r) => [rel(r.due_at, now, tz) + (r.repeat ? ` <span class="meta">${e(r.repeat)}</span>` : ""), e(cut(r.text, 80))])) : UNKNOWN);

  // Approvals
  parts.push(`<h2>Approvals</h2>`);
  if (!s.approvals.ok) parts.push(UNKNOWN);
  else {
    parts.push(s.approvals.v.pending.length ? table(["waiting", "summary"], s.approvals.v.pending.map((p) => [`<code>${e(p.type)}</code>`, e(p.summary)])) : `<p class="meta">nothing waiting</p>`);
    parts.push(`<details><summary>Recent outcomes</summary>${table(["when", "type", "outcome", "summary"], s.approvals.v.recent.map((r) => [rel(r.at, now, tz), `<code>${e(r.type)}</code>`, pill(r.outcome), e(r.summary)]))}</details>`);
  }

  // Legal check
  parts.push(`<h2>Legal check</h2>`);
  parts.push(s.legal.ok ? table(["when", "tool", "verdict", "reason"], s.legal.v.map((r) => [rel(r.at, now, tz), `<code>${e(r.tool)}</code>`, pill(r.verdict), e(r.reason)])) : UNKNOWN);

  parts.push(tradingHtml(s.trading, now, tz));
  parts.push(torrentsHtml(s.torrents));

  // Spend
  parts.push(`<h2>Spend</h2>`);
  if (!s.spend.ok) parts.push(UNKNOWN);
  else {
    const total = (r: { usd: number }[]) => usd(r.reduce((a, x) => a + x.usd, 0));
    const kinds = (r: { kind: string; usd: number; calls: number }[]) => r.map((x) => `${e(x.kind)} ${usd(x.usd)} <span class="meta">(${x.calls})</span>`).join(", ") || "nothing";
    parts.push(`<p>Today <b>${total(s.spend.v.today)}</b>: ${kinds(s.spend.v.today)}<br>Last 7 days <b>${total(s.spend.v.week)}</b>: ${kinds(s.spend.v.week)}</p>`);
  }

  parts.push(hostHtml(s.host, now, tz));

  // Log tail
  parts.push(`<h2>Log</h2><nav>${LEVELS.map((l) => (l === o.level ? `<b>${l}+</b>` : `<a href="${href({ level: l })}">${l}+</a>`)).join(" ")}</nav>`);
  parts.push(
    logs.ok
      ? `<pre>${logs.v
          .slice()
          .reverse()
          .map((l) => `<span class="l-${l.level}">${e(l.t.slice(11, 19))} ${e(l.level.padEnd(5))} ${e(l.msg)}</span>${l.fields.map(([k, v]) => ` ${e(k)}=${e(v)}`).join("")}`)
          .join("\n") || "(nothing yet)"}</pre>`
      : UNKNOWN,
  );

  const refresh = o.refresh ? `<meta http-equiv="refresh" content="${OPS_REFRESH_S}">` : "";
  const toggle = o.refresh ? `<a href="${href({ refresh: "0" })}">pause refresh</a>` : `<a href="${e(`?${new URLSearchParams({ k: o.key, level: o.level })}`)}">resume refresh</a>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">${refresh}
<title>Mormo ops</title><style>${CSS}</style></head><body><h1>Mormo ops</h1><p class="meta">${e(formatLocal(now, tz))} · ${o.refresh ? `refreshes every ${OPS_REFRESH_S}s` : "paused"} · ${toggle}</p>
${parts.join("\n")}</body></html>`;
}

/** Torrent fetch: VPN, disk against the quota, active jobs by id. Never torrent names (strangers' text). */
function torrentsHtml(s: Snapshot["torrents"]): string {
  if (!s.ok) return `<h2>Torrents</h2>${UNKNOWN}`;
  const t = s.v;
  if (!t) return "";
  const size = (b: number | null) => (b === null ? "—" : `${(b / 1024 ** 3).toFixed(1)} GB`);
  const vpn = t.vpn === "up" ? pill("up") : pill("down") + (t.vpn === "no worker" ? " worker not running" : " VPN down");
  return `<h2>Torrents</h2><p>VPN ${vpn}${t.reason ? ` <span class="meta">${e(cut(scrub(t.reason), 160))}</span>` : ""}<br>Disk ${size(t.used_bytes)} of ${size(t.quota_bytes)}</p>${table(
    ["job", "state", "done", "size", "peers", "eta"],
    t.jobs.map((j) => [`<code>${e(j.id)}</code>`, pill(j.state === "downloading" ? "running" : j.state), j.pct === null ? "—" : `${j.pct}%`, size(j.total_bytes), e(j.peers ?? "—"), j.eta_s === null ? "—" : span(j.eta_s * 1000)]),
  )}`;
}

// Trading: only when a bot reports in.
function tradingHtml(s: Snapshot["trading"], now: number, tz: string): string {
  if (!s.ok) return `<h2>Trading bot</h2>${UNKNOWN}`;
  if (!s.v) return "";
  const t = s.v;
  const n = (v: number | undefined) => (v === undefined ? "unknown" : usd(v));
  return `<h2>Trading bot</h2><p>${pill(t.state)} equity ${n(t.equity_usd)}, P&amp;L ${n(t.pnl_usd)}, loss-limit headroom ${n(t.loss_limit_headroom_usd)}<br>Position: ${e(t.position ?? "none")}<br>Last trade: ${t.last_trade ? `${rel(t.last_trade.at, now, tz)}, ${e(cut(t.last_trade.summary, 120))}` : "none"}</p>`;
}

function hostHtml(s: Snapshot["host"], now: number, tz: string): string {
  if (!s.ok) return `<h2>Host</h2>${UNKNOWN}`;
  const h = s.v;
  return `<h2>Host</h2><p>Mormo up ${span(h.uptime)}; ${e(h.version)}</p>${
    h.checks
      ? `${table(["target", "status", "details"], h.checks.rows.map((r) => [e(r.label), pill(r.status), e(r.details)]))}<p class="meta">checked ${rel(h.checks.at, now, tz)}</p>`
      : `<p class="unk">unknown (checking)</p>`
  }`;
}

/** The portal user's ops page: trading bot, host health, build status. No log, no links into owner pages. */
export function renderGuestOps(s: ReturnType<Ops["guestSnapshot"]>, o: { tz: string; user: string; refresh: boolean }): string {
  const { now } = s;
  const builds = !s.builds.ok
    ? UNKNOWN
    : !s.builds.v
      ? `<p class="meta">no build pipeline on this server</p>`
      : table(
          ["#", "status", "stage", "time"],
          s.builds.v.map((b) => [e(b.id), pill(b.status.replace("_", " ")), e(b.stage ?? ""), b.elapsed !== undefined && b.status === "building" ? span(b.elapsed) : "—"]),
        );
  const refresh = o.refresh ? `<meta http-equiv="refresh" content="${OPS_REFRESH_S}">` : "";
  const toggle = o.refresh ? `<a href="?refresh=0">pause refresh</a>` : `<a href="?">resume refresh</a>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">${refresh}
<title>Mormo ops</title><style>${CSS}</style></head><body><h1>Mormo ops</h1><p class="meta">${e(formatLocal(now, o.tz))} · signed in as ${e(o.user)} · ${toggle} · <a href="/bot/">trading bot</a></p>
${tradingHtml(s.trading, now, o.tz)}
${hostHtml(s.host, now, o.tz)}
<h2>Builds</h2>${builds}</body></html>`;
}
