import type { IncomingMessage, ServerResponse } from "node:http";
import type { DB } from "./db.js";
import { kvGet } from "./db.js";
import { escapeHtml, forwardedFromOutside, privatePeer, type Pages } from "./pages.js";
import { log, recentLogs, type Level, type LogLine } from "./log.js";
import type { Jobs, JobView, TurnTracker } from "./live.js";
import type { PendingAction } from "./agent/actions.js";
import type { BuildResult, SelfEdit } from "./selfedit.js";
import { dur, type Fleet } from "./fleet.js";
import { queryActivity } from "./activity.js";
import { appPage, OUT, type AppPageOut } from "./app-page.js";
import { loudAlerts, type Nav } from "./app-nav.js";
import type { BackupResult, Restored } from "./backup.js";
import type { UpdateRow } from "./updates.js";
import { dayStart } from "./usage.js";
import { formatTime } from "./time.js";
import { recentLegal } from "./agent/legal.js";
import type { Magnets } from "./magnet.js";
import { rebuildOf, timedOut, toneOf } from "./changes.js";
import { archived, interrupted } from "./shipqueue.js";
import * as ui from "./ui/index.js";

// The ops pages: what Mormo is doing, what's coming, and what it runs on, read-only. In the app
// they are four tabs (now, schedule, system, log), each keeping itself current with
// src/web/refresh.js. At a signed link (/ops) everything is on one page, which reloads itself with
// a meta refresh, so the pages server's script-free CSP stays as it is.
//
// "Needs attention" is the one judgement here: each line is a thing that is wrong now, read from
// the record that would clear it, so a line goes when the trouble does.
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
  if (!privatePeer(req.socket?.remoteAddress ?? "") || forwardedFromOutside(req)) return false;
  const h = req.headers;
  let want: string;
  try {
    want = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  const hostOk = (v: string) => {
    const host = v.trim().toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    return host === want || host === "localhost" || privatePeer(host);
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
  selfEdit?: Pick<SelfEdit, "available" | "jobs" | "result" | "log" | "appOf">;
  /** "ready, offer queued (waiting for build #12)" for a ready build whose ship offer is held. */
  shipWait?: (id: string) => string | undefined;
  changeLink?: (id: string) => string;
  /** The signed link to the list of every self-edit (the table here shows the recent ones). */
  changesIndex?: () => string;
  fleet?: Pick<Fleet, "checkAll" | "checks" | "nextPoll" | "history">;
  /** Each thing Mormo depends on and whether it's answering (src/alerts/health.ts). */
  health?: () => { name: string; label: string; failing: boolean }[];
  /** What Mormo keeps up to date (src/updates.ts). */
  updates?: () => UpdateRow[];
  /** The last nightly backup, and the last one shown to restore. */
  backup?: () => { last?: BackupResult; restored?: Restored };
  /** Signed-in sessions of the owner's, and devices with notifications on. */
  devices?: () => { sessions: number; push: number };
  trading?: () => TradingPanel | undefined;
  /** Torrent fetch, when set up: VPN, disk use, active jobs. */
  torrents?: () => ReturnType<Magnets["opsView"]>;
  /** The research runner's one line (src/research-page.ts); its page is /ops/research. */
  research?: () => string;
  logs?: () => LogLine[];
  /** The portal user a request's session belongs to, if they have the ops_limited area (src/portal.ts). */
  guest?: (req: IncomingMessage) => string | undefined;
  /** That user's nav: only their areas. */
  guestNav?: (user: string) => ui.NavItem[];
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
  private uptimes?: { at: number; rows: { name: string; label: string; status: string; at: number; uptime_pct: number | null; outages: number }[] };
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

  /** Every fleet target's last recorded check, with the past day's uptime; worked out at most once a minute. */
  private fleetRows() {
    const fleet = this.d.fleet;
    const now = this.now();
    if (fleet && (!this.uptimes || now - this.uptimes.at > 60_000)) {
      const last = this.d.db.prepare("SELECT status, at FROM fleet_checks WHERE target = ? ORDER BY at DESC, id DESC LIMIT 1");
      this.uptimes = {
        at: now,
        rows: fleet.checks.map((c) => {
          const r = last.get(c.target.name) as { status: string; at: number } | undefined;
          const h = fleet.history(c.target.name, now - 86400_000, now);
          return { name: c.target.name, label: c.label, status: r?.status ?? "unknown", at: r?.at ?? 0, uptime_pct: h.uptime_pct, outages: h.outages.length };
        }),
      };
    }
    return this.uptimes?.rows;
  }

  private readEdits() {
    const se = this.d.selfEdit;
    if (!se?.available) return undefined;
    const now = this.now();
    const list = se.jobs().filter((j) => !archived(this.d.db, j.id)).slice(0, 10);
    return list.map((j) => {
      // A build the watcher timed out isn't building any more, whatever its result file says.
      if (j.status === "building" && timedOut(this.d.db, j.id)) j = { ...j, status: "timed_out" };
      // Nor one startup found with no builder running (src/shipqueue.ts).
      if (j.status === "building" && interrupted(this.d.db, j.id)) j = { ...j, status: "interrupted" };
      const wait = j.status === "ready" && !j.ship ? this.d.shipWait?.(j.id) : undefined;
      if (wait) j = { ...j, status: wait };
      const res = se.result(j.id);
      const r: BuildResult | undefined = j.status === "building" ? res : undefined;
      const started = msOf(res?.started_at) ?? (Number(kvGet(this.d.db, `selfedit.started.${j.id}`)) || undefined);
      const tail = r
        ? se
            .log(j.id, stageLog(r.stage))
            .split("\n")
            .filter((l) => l.trim())
            .slice(-15)
            .map((l) => cut(scrub(l), 240))
        : [];
      return { id: j.id, title: j.project ? `${se.appOf(j.id)?.title ?? j.project}: ${j.title}` : j.title, status: j.ship ?? j.status, stage: r?.stage, started, elapsed: started ? now - started : undefined, tail };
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
          result: r.failures ? `failing (${r.failures} in a row)` : !r.last_run ? "not run yet" : r.kind === "watch" ? "checked" : !last_result || /^NOTHING\.?$/i.test(last_result.trim()) ? "nothing to report" : "sent you a message",
        }));
      }),
      reminders: section("reminders", () => db.prepare("SELECT id, text, due_at, repeat FROM reminders WHERE status = 'pending' ORDER BY due_at LIMIT 20").all() as { id: number; text: string; due_at: number; repeat: string | null }[]),
      approvals: section("approvals", () => ({
        // The type and the first line only, with any code taken out: approving stays in the chat.
        pending: this.d.pending(now).map((a) => ({ type: a.tool, summary: cut(scrub(a.summary.split("\n")[0] ?? ""), 140) })),
        // What the owner answered or let lapse; what Mormo did on its own is on the activity page.
        recent: queryActivity(db, { max: 10, outcomes: ["completed", "failed", "denied", "expired"] }).map((r) => ({ at: r.at, type: r.type, outcome: r.outcome, summary: cut(r.summary, 140) })),
      })),
      // The legal check's non-allow results. The reason is the check's own one line, scrubbed like the rest.
      legal: section("legal", () => recentLegal(db, 20).map((r) => ({ ...r, reason: cut(scrub(r.reason), 160) }))),
      trading: section("trading", () => this.d.trading?.()),
      torrents: section("torrents", () => this.d.torrents?.()),
      research: section("research", () => this.d.research?.()),
      spend: section("spend", () => {
        const q = (since: number) => db.prepare("SELECT kind, SUM(cost) AS usd, COUNT(*) AS calls FROM usage WHERE at >= ? GROUP BY kind ORDER BY usd DESC").all(since) as { kind: string; usd: number; calls: number }[];
        return { today: q(dayStart(now, tz)), week: q(now - 7 * 86400_000) };
      }),
      host: section("host", () => ({ uptime: now - this.d.started, version: this.d.version(), checks: this.hostRows() })),
      alerts: section("alerts", () => loudAlerts(db)),
      health: section("health", () => this.d.health?.()),
      fleet: section("fleet", () => this.fleetRows()),
      updates: section("updates", () => this.d.updates?.()),
      backup: section("backup", () => this.d.backup?.()),
      devices: section("devices", () => this.d.devices?.()),
      // This process's own error lines of the last hour.
      errors: section("errors", () => (this.d.logs ?? recentLogs)().filter((l) => l.level === "error" && now - Date.parse(l.t) < 3600_000).length),
    };
  }

  private logs(sp: URLSearchParams): { level: Level; lines: Section<SafeLogLine[]> } {
    const level = (LEVELS as string[]).includes(sp.get("level") ?? "") ? (sp.get("level") as Level) : "info";
    return { level, lines: section("logs", () => logTail((this.d.logs ?? recentLogs)(), level, 200)) };
  }

  /** Everything on one page without a script, for the signed link. */
  page(sp: URLSearchParams): string {
    return renderOps(this.snapshot(), this.logs(sp), { tz: this.d.tz, refresh: sp.get("refresh") !== "0", key: sp.get("k") ?? "", changeLink: this.d.changeLink, changesIndex: this.d.changesIndex });
  }

  /** One of the app's tabs, behind its session; its links carry no key. */
  appPage(tab: OpsTab, sp: URLSearchParams, nav: Nav): AppPageOut {
    const s = this.snapshot();
    const refresh = sp.get("refresh") !== "0";
    const query = (p: Record<string, string>) => (Object.keys(p).length ? `?${new URLSearchParams(p)}` : "?");
    const logs = this.logs(sp);
    const level: Record<string, string> = sp.has("level") ? { level: logs.level } : {};
    const o: View = { tz: this.d.tz, app: true, changeLink: (id) => `/changes/${id}`, changesIndex: () => "/changes", levelHref: (l) => query({ level: l, ...(refresh ? {} : { refresh: "0" }) }) };
    const sec = sections();
    TAB_PARTS[tab](sec, s, o, logs);
    const toggle = refresh ? `<a href="${e(query({ ...level, refresh: "0" }))}">pause</a>` : `<a href="${e(query(level))}">resume</a>`;
    return appPage({
      title: TAB_TITLES[tab],
      nav,
      // The date once, up here; it moves with each refresh.
      lede: `<span id="as-of">${e(formatTime(s.now, this.d.tz))}</span> · ${toggle}`,
      body: `${OUT}<div id="live">${sec.html()}</div>`,
      ...(refresh ? { scripts: ["refresh.js"] } : {}),
    });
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
        // UTC only for portal users: the owner's local city isn't theirs to see.
        else res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" }).end(renderGuestOps(this.guestSnapshot(), { tz: "UTC", user, refresh: url.searchParams.get("refresh") !== "0", nav: this.d.guestNav?.(user) }));
      }
      return true;
    };
  }
}

// ── Rendering ─────────────────────────────────────────────────────────────────

// On the design system (src/ui, docs/design-system.md): a plain document, one h2 per section and
// one list item per thing (what it is, then its times and state as plain words), a second line
// only when there's something to say, and a red error line only when there is one. Nothing
// repeats a field label per row.

const e = (v: unknown) => escapeHtml(String(v ?? ""));
const usd = (n: number) => `$${n.toFixed(2)}`;
const span = (ms: number) => (ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))}s` : dur(ms));
const UNKNOWN = ui.empty("unknown");

/** "6s ago" or "in 10h", with the local time on hover; empty without a time. */
function rel(at: number | null | undefined, now: number, tz: string): string {
  if (!at) return "";
  return `<span title="${e(formatTime(at, tz))}">${ui.ago(at, now)}</span>`;
}

/** A loop's timing on one line: "6s ago → in 10h", either side left out when there's no time. */
function loopTimes(last: number | null, next: number | null, now: number, tz: string): string {
  const l = rel(last, now, tz);
  const n = rel(next, now, tz);
  return l && n ? `${l} → ${n}` : n ? `→ ${n}` : l;
}

// Only errors get a color; debug lines are muted so the rest stand out.
const LOG_CLASS: Record<Level, string> = { debug: "meta", info: "", warn: "", error: "err" };

/** The page's sections, in the order they're added. */
function sections() {
  const out: string[] = [];
  return {
    add(label: string, body: string, extra = "") {
      out.push(ui.heading(label, extra) + body);
    },
    /** Without a heading, where the page's own says it. */
    raw(html: string) {
      out.push(html);
    },
    html: () => out.join("\n"),
  };
}
type Sections = ReturnType<typeof sections>;

type Snapshot = ReturnType<Ops["snapshot"]>;
type OpsTab = "now" | "schedule" | "system" | "log";
type Logs = { level: Level; lines: Section<SafeLogLine[]> };

interface View {
  tz: string;
  /** In the app: links to the app's own pages, which the session opens. */
  app: boolean;
  changeLink?: (id: string) => string;
  changesIndex?: () => string;
  levelHref: (l: Level) => string;
}
type Part = (sec: Sections, s: Snapshot, o: View, logs: Logs) => void;

/** A state as a word in its color. */
const good = (text: string) => `<span class="st-ok">${e(text)}</span>`;
const warn = (text: string) => `<span class="st-warn">${e(text)}</span>`;
const bad = (text: string) => `<span class="err">${e(text)}</span>`;
const fleetTone = (status: string) => (status === "up" ? good : status === "down" ? bad : warn)(status);


const attention: Part = (sec, s, o) => {
  const { now } = s;
  const items: ui.RowItem[] = [];
  const v = <T,>(x: Section<T>, name: string): T | undefined => {
    if (x.ok) return x.v;
    items.push({ title: `couldn't read ${name}`, meta: warn("unknown") });
    return undefined;
  };
  const inApp = (href: string) => (o.app ? href : undefined);
  const alerts = v(s.alerts, "alerts") ?? [];
  for (const a of alerts) items.push({ title: e(cut(scrub(a.title), 140)), href: inApp(`/alerts/${a.id}`), meta: `${bad(a.severity)} · ${rel(a.created_at, now, o.tz)}` });
  // A failing check raises an alert of its own; one acknowledged or snoozed is still failing.
  const said = new Set(alerts.map((a) => a.title));
  for (const h of v(s.health, "health checks") ?? []) if (h.failing && !said.has(`${h.label} is down`)) items.push({ title: e(h.label), href: inApp("/app/ops/system"), meta: bad("not answering") });
  for (const f of v(s.fleet, "the fleet") ?? []) if ((f.status === "down" || f.status === "degraded") && !said.has(`${f.label} is down`)) items.push({ title: e(f.label), href: inApp("/app/ops/system"), meta: `${fleetTone(f.status)} · checked ${rel(f.at, now, o.tz)}` });
  for (const j of v(s.jobs, "loops") ?? []) if (j.state === "erroring") items.push({ title: e(j.label), href: inApp("/app/ops/schedule"), meta: `${bad("erroring")} · ${rel(j.last_error?.at, now, o.tz)}` });
  for (const t of v(s.tasks, "tasks") ?? []) if (t.failures) items.push({ title: e(t.title), href: inApp(`/tasks/${t.id}`), meta: bad(`failed ${t.failures} in a row`) });
  const edits = v(s.edits, "builds") ?? [];
  // One that a later self-edit rebuilds is being dealt with.
  const rebuilt = new Set(edits.map((b) => rebuildOf(b.title)));
  for (const b of edits) if (toneOf(b.status.replace("_", " ")) === "err" && !rebuilt.has(b.id) && b.started && now - b.started < 86400_000) items.push({ title: `Build #${e(b.id)} ${e(b.title)}`, href: o.changeLink?.(b.id), meta: `${bad(b.status.replace("_", " "))} · ${rel(b.started, now, o.tz)}` });
  for (const u of v(s.updates, "updates") ?? []) if (u.state === "failed") items.push({ title: `${e(u.what)} update`, href: inApp("/app/ops/system"), meta: bad("failed") });
  const errors = v(s.errors, "the log") ?? 0;
  if (errors) items.push({ title: `${errors} error${errors === 1 ? "" : "s"} in the log this hour`, href: inApp("/app/ops/log?level=error") });
  if (items.length) sec.add("Needs attention", ui.rows(items));
  else sec.add("Needs attention", `<p>${good("All good.")} <span class="meta">Alerts, checks, loops, tasks, builds and the log.</span></p>`);
};

const approvals: Part = (sec, s, o) => {
  if (!s.approvals.ok) return sec.add("Approvals", UNKNOWN);
  const { pending, recent } = s.approvals.v;
  if (o.app) return pending.length ? sec.add("Waiting on you", ui.rows(pending.map((p) => ({ title: e(p.summary), href: "/app/inbox" })))) : undefined;
  sec.add(
    "Approvals",
    `${ui.rows(pending.map((p) => ({ title: e(p.summary), meta: `<code>${e(p.type)}</code>` })), "nothing waiting")}<details><summary>recent outcomes</summary>${ui.rows(
      recent.map((r) => ({ title: e(r.summary), meta: [e(r.outcome), rel(r.at, s.now, o.tz)].filter(Boolean).join(" · "), detail: `<code>${e(r.type)}</code>` })),
      "none yet",
    )}</details>`,
  );
};

const agent: Part = (sec, s, { tz }) => {
  const { now } = s;
  if (!s.agent.ok) return sec.add("Agent", UNKNOWN);
  const a = s.agent.v;
  const turn = a.turns.length ? a.turns.map((t) => `${e(t.kind)} turn, running for ${span(now - t.started)}`).join("<br>") : "idle";
  const tool = a.current.map((c) => `<code>${e(c.tool)}</code> for ${span(now - c.started)}`).join(", ");
  const mode = `${e(a.mode.mode)} <span class="meta">${e(a.mode.model)}, ${e(a.mode.speed)}${a.mode.until ? `, until ${e(formatTime(a.mode.until, tz))}` : ""}</span>`;
  const recent = ui.rows(
    a.recent.map((c) => ({ title: `<code>${e(c.tool)}</code>`, meta: `${c.ok ? "ok" : bad("error")} · ${e(c.ms)}ms · ${rel(c.at, now, tz)}` })),
    "no tool calls since the last restart",
  );
  sec.add("Agent", `${ui.kv([["turn", turn], ["tool now", tool], ["mode", mode]])}<details data-k="calls"><summary>recent tool calls</summary>${recent}</details>`);
};

const builds: Part = (sec, s, o) => {
  if (!s.edits.ok) return sec.add("Self-edits", UNKNOWN);
  if (!s.edits.v) return sec.add("Self-edits", ui.empty("the self-edit pipeline isn't set up on this server"));
  // A build in progress gets its log tail; the rest are one row each, linked to their review page.
  const building = s.edits.v
    .filter((x) => x.status === "building")
    .map((b) => `<p>${ui.row({ title: `<b>#${e(b.id)}</b> ${e(b.title)}`, meta: [warn("building"), e(b.stage ?? ""), b.elapsed !== undefined ? span(b.elapsed) : ""].filter(Boolean).join(" · ") })}</p><pre>${e(b.tail.join("\n") || "(no log yet)")}</pre>`);
  const done = s.edits.v.filter((x) => x.status !== "building").slice(0, o.app ? 5 : 10);
  const tone = (status: string) => {
    const t = status.replace("_", " "), cls = toneOf(t);
    return cls ? `<span class="${cls}">${e(t)}</span>` : e(t);
  };
  const list = done.length || !building.length ? ui.rows(done.map((x) => ({ title: `#${e(x.id)} ${e(x.title)}`, meta: tone(x.status), href: o.changeLink?.(x.id) })), "no self-edits yet") : "";
  sec.add("Self-edits", building.join("") + list, o.changesIndex ? `<a href="${e(o.changesIndex())}">all self-edits →</a>` : "");
};

const research: Part = (sec, s) => {
  // A line for each running job, and the runner's; the page itself is behind the app session (owner only).
  if (!s.research.ok) sec.add("Research", UNKNOWN);
  else if (s.research.v) sec.add("Research", `<p>${e(s.research.v)}</p>`, `<a href="/ops/research">every job and trial, and cancel →</a>`);
};

/** The next few things due, tasks and reminders together. */
const nextUp: Part = (sec, s, o) => {
  if (!s.tasks.ok || !s.reminders.ok) return sec.add("Next up", UNKNOWN);
  const all = [
    ...s.tasks.v.filter((t) => t.next_run < 8e15).map((t) => ({ at: t.next_run, title: e(t.title), href: `/tasks/${t.id}`, what: t.kind === "watch" ? "watch" : "task" })),
    ...s.reminders.v.map((r) => ({ at: r.due_at, title: e(r.text), href: undefined, what: "reminder" })),
  ].sort((a, b) => a.at - b.at);
  sec.add("Next up", ui.rows(all.slice(0, 6).map((x) => ({ title: x.title, href: x.href, meta: `${x.what} · ${rel(x.at, s.now, o.tz)}` })), "nothing scheduled"), `<a href="/app/ops/schedule">everything scheduled →</a>`);
};

const tasks: Part = (sec, s, o) => {
  const { now } = s;
  sec.add(
    "Tasks and watches",
    s.tasks.ok
      ? ui.rows(
          s.tasks.v.map((t) => {
            const last = rel(t.last_run, now, o.tz);
            return {
              title: `${t.kind === "watch" ? "watch: " : ""}${e(t.title)}`,
              href: o.app ? `/tasks/${t.id}` : undefined,
              meta: rel(t.next_run < 8e15 ? t.next_run : null, now, o.tz),
              detail: [t.failures ? "" : e(t.result), last, t.kind === "agent" && t.cost ? `${usd(t.cost)} so far` : ""].filter(Boolean).join(" · "),
              error: t.failures ? e(t.result) : undefined,
            };
          }),
          "no standing tasks",
        )
      : UNKNOWN,
  );
};

const reminders: Part = (sec, s, { tz }) => {
  sec.add(
    "Reminders",
    s.reminders.ok
      ? ui.rows(s.reminders.v.map((r) => ({ title: e(r.text), meta: [rel(r.due_at, s.now, tz), r.repeat ? e(r.repeat) : ""].filter(Boolean).join(" · ") })), "no pending reminders")
      : UNKNOWN,
  );
};

const loops: Part = (sec, s, { tz }) => {
  const { now } = s;
  sec.add(
    "Loops",
    s.jobs.ok
      ? ui.rows(
          s.jobs.v.map((j) => ({
            title: e(j.label),
            meta: [j.state === "erroring" ? bad(j.state) : e(j.running > 1 ? `${j.state} ×${j.running}` : j.state), loopTimes(j.last_run, j.next_run, now, tz)].filter(Boolean).join(" · "),
            // A loop that has since run cleanly is fine again: only a live error gets a line.
            error: j.state === "erroring" && j.last_error ? `${rel(j.last_error.at, now, tz)}: ${e(cut(scrub(j.last_error.message), 160))}` : undefined,
          })),
          "no loops",
        )
      : UNKNOWN,
    "Mormo's own background work: last run → next run.",
  );
};

const checks: Part = (sec, s) => {
  if (!s.health.ok) sec.add("Health checks", UNKNOWN);
  else if (s.health.v) sec.add("Health checks", ui.rows(s.health.v.map((h) => ({ title: e(h.label), meta: h.failing ? bad("not answering") : good("ok") })), "none set up"), "Tried every five minutes; two misses in a row count as down.");
};

/** Mormo's process, then every server and site it watches: the live check's words where there are any, and the past day. */
const fleetPart: Part = (sec, s, { tz }) => {
  const { now } = s;
  const h = s.host.ok ? s.host.v : undefined;
  const live = new Map(h?.checks?.rows.map((r) => [r.name, r]));
  const about = h ? ui.kv([["mormo", `${e(h.version)}, started ${span(h.uptime)} ago`]]) : UNKNOWN;
  if (!s.fleet.ok) return sec.add("Servers", about + UNKNOWN);
  const rows = (s.fleet.v ?? []).map((f) => {
    const r = live.get(f.name);
    return {
      title: e(f.label),
      meta: [fleetTone(r?.status ?? f.status), f.uptime_pct === null ? "" : `${f.uptime_pct}% up`, f.outages ? `${f.outages} outage${f.outages === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · "),
      detail: [r ? e(r.details) : "", r ? `checked ${rel(h!.checks!.at, now, tz)}` : f.at ? `checked ${rel(f.at, now, tz)}` : "not checked yet"].filter(Boolean).join(" · "),
    };
  });
  sec.add("Servers", about + (rows.length ? ui.rows(rows) : ""), rows.length ? "Uptime and outages are the past 24 hours." : "");
};

const updatesPart: Part = (sec, s, { tz }) => {
  if (!s.updates.ok) sec.add("Updates", UNKNOWN);
  else if (s.updates.v) {
    const tone = { current: good, updating: warn, behind: warn, failed: bad, "not set up": (t: string) => e(t) } as const;
    sec.add("Updates", ui.rows(s.updates.v.map((u) => ({ title: e(u.what), meta: [e(u.current), tone[u.state](u.state)].filter(Boolean).join(" · "), detail: u.detail ? e(cut(scrub(u.detail), 200)) : undefined })), "nothing tracked"));
  }
  if (!s.backup.ok) sec.add("Backups", UNKNOWN);
  else if (s.backup.v) {
    const { last, restored } = s.backup.v;
    sec.add(
      "Backups",
      ui.kv([
        ["last nightly backup", last ? `${rel(last.at, s.now, tz)} <span class="meta">${(last.bytes / 1024 ** 2).toFixed(0)} MB, encrypted</span>` : warn("none yet")],
        ["last test restore", restored ? `${rel(restored.at, s.now, tz)} <span class="meta">of the backup made ${rel(restored.backup_at, s.now, tz)}</span>` : warn("none yet")],
      ]),
    );
  }
  if (s.devices.ok && s.devices.v) {
    const { sessions, push } = s.devices.v;
    sec.add("Devices", ui.kv([["signed in", `${sessions} session${sessions === 1 ? "" : "s"}`], ["notifications on", `${push} device${push === 1 ? "" : "s"}`]]), `<a href="/app/settings">settings →</a>`);
  }
};

const legal: Part = (sec, s, { tz }) => {
  sec.add(
    "Legal check",
    s.legal.ok
      ? ui.rows(s.legal.v.map((r) => ({ title: `<code>${e(r.tool)}</code>`, meta: [e(r.verdict), rel(r.at, s.now, tz)].filter(Boolean).join(" · "), detail: e(r.reason) })), "nothing flagged")
      : UNKNOWN,
  );
};

const spend: Part = (sec, s) => {
  if (!s.spend.ok) return sec.add("Spend", UNKNOWN);
  const { today, week } = s.spend.v;
  const total = (r: { usd: number }[]) => usd(r.reduce((a, x) => a + x.usd, 0));
  // Today's kinds are a subset of the week's.
  const kinds = week.map((w) => [e(w.kind), usd(today.find((t) => t.kind === w.kind)?.usd ?? 0), usd(w.usd), String(w.calls)]);
  sec.add(
    "Spend",
    ui.kv([
      ["today", total(today)],
      ["7 days", total(week)],
    ]) + ui.table(["kind", "today", "7 days", "calls"], kinds, { right: [1, 2, 3] }, "nothing spent"),
    "Mormo's own model calls, worked out from list prices. Each self-edit's cost is with its build.",
  );
};

const logPart: Part = (sec, _s, o, { level, lines }) => {
  const levels = `<p>level: ${ui.links(LEVELS.map((l) => ({ label: `${l}+`, href: o.levelHref(l), current: l === level })))}</p>`;
  const note = "Newest first, in UTC, since the last restart. Private values are left out.";
  const tail = lines.ok
    ? `<pre>${lines.v
        .slice()
        .reverse()
        .map((l) => `<span${LOG_CLASS[l.level] ? ` class="${LOG_CLASS[l.level]}"` : ""}>${e(l.t.slice(11, 19))} ${e(l.level.padEnd(5))} ${e(l.msg)}</span>${l.fields.map(([k, v]) => ` ${e(k)}=${e(v)}`).join("")}`)
        .join("\n") || "(nothing yet)"}</pre>`
    : UNKNOWN;
  if (o.app) sec.raw(`<p class="meta">${note}</p>${levels}${tail}`);
  else sec.add("Log", levels + tail, note);
};

const trading: Part = (sec, s, o) => tradingSection(sec, s.trading, s.now, o.tz);
const torrents: Part = (sec, s) => torrentsSection(sec, s.torrents);
const torrentsIfBusy: Part = (sec, s) => void (s.torrents.ok && s.torrents.v?.jobs.length && torrentsSection(sec, s.torrents));

const all = (...parts: Part[]): Part => (sec, s, o, logs) => parts.forEach((p) => p(sec, s, o, logs));
/** What each tab shows, in order. */
const TAB_PARTS: Record<OpsTab, Part> = {
  now: all(attention, approvals, agent, builds, research, torrentsIfBusy, nextUp),
  schedule: all(tasks, reminders, loops),
  system: all(fleetPart, checks, updatesPart, spend, trading, torrents, legal),
  log: logPart,
};
const TAB_TITLES: Record<OpsTab, string> = { now: "Now", schedule: "Schedule", system: "System", log: "Log" };
const ON_ONE_PAGE = all(attention, approvals, agent, builds, research, trading, torrents, tasks, reminders, loops, fleetPart, checks, updatesPart, spend, legal, logPart);

function renderOps(s: Snapshot, logs: Logs, o: { tz: string; refresh: boolean; key: string; changeLink?: (id: string) => string; changesIndex?: () => string }): string {
  const query = (p: Record<string, string>) => `?${new URLSearchParams({ k: o.key, ...p })}`;
  const sec = sections();
  ON_ONE_PAGE(sec, s, { tz: o.tz, app: false, changeLink: o.changeLink, changesIndex: o.changesIndex, levelHref: (l) => query({ level: l, ...(o.refresh ? {} : { refresh: "0" }) }) }, logs);
  const toggle = o.refresh ? `<a href="${e(query({ level: logs.level, refresh: "0" }))}">pause</a>` : `<a href="${e(query({ level: logs.level }))}">resume</a>`;
  return ui.page({
    title: "Mormo ops",
    h1: "Ops",
    kicker: "ops",
    topRight: toggle,
    lede: `${e(formatTime(s.now, o.tz))} · ${o.refresh ? `refreshes every ${OPS_REFRESH_S}s` : "paused"}`,
    refresh: o.refresh ? OPS_REFRESH_S : undefined,
    body: sec.html(),
  });
}

/** Torrent fetch: VPN, disk against the quota, active jobs by id. Never torrent names (strangers' text). */
function torrentsSection(sec: Sections, s: Snapshot["torrents"]): void {
  if (!s.ok) return sec.add("Torrents", UNKNOWN);
  const t = s.v;
  if (!t) return;
  const size = (b: number | null) => (b === null ? "" : `${(b / 1024 ** 3).toFixed(1)} GB`);
  const vpn = t.vpn === "up" ? "up" : t.vpn === "no worker" ? "down (worker not running)" : "down";
  const disk = t.used_bytes === null && t.quota_bytes === null ? "" : `${size(t.used_bytes) || "?"} of ${size(t.quota_bytes) || "?"}`;
  const jobs = ui.rows(
    t.jobs.map((j) => ({
      title: `<code>${e(j.id)}</code>`,
      meta: [e(j.state), j.pct === null ? "" : `${j.pct}%`, size(j.total_bytes), j.peers == null ? "" : `${e(j.peers)} peers`, j.eta_s === null ? "" : `eta ${span(j.eta_s * 1000)}`]
        .filter(Boolean)
        .join(" · "),
    })),
    "no active jobs",
  );
  const reason = t.vpn !== "up" && t.reason ? `<p class="err">${e(cut(scrub(t.reason), 160))}</p>` : "";
  sec.add("Torrents", ui.kv([["vpn", vpn], ["disk", disk]]) + reason + jobs);
}

// Trading: only when a bot reports in.
function tradingSection(sec: Sections, s: Snapshot["trading"], now: number, tz: string): void {
  if (!s.ok) return sec.add("Trading bot", UNKNOWN);
  if (!s.v) return;
  const t = s.v;
  const n = (v: number | undefined) => (v === undefined ? "?" : usd(v));
  sec.add(
    "Trading bot",
    ui.kv([
      ["state", e(t.state)],
      ["equity", n(t.equity_usd)],
      ["p&l", n(t.pnl_usd)],
      ["loss headroom", n(t.loss_limit_headroom_usd)],
      ["position", t.position ? e(t.position) : ""],
      ["last trade", t.last_trade ? `${e(t.last_trade.summary)} <span class="meta">${rel(t.last_trade.at, now, tz)}</span>` : ""],
    ]),
  );
}

function hostSection(sec: Sections, s: Snapshot["host"], now: number, tz: string): void {
  if (!s.ok) return sec.add("Host", UNKNOWN);
  const h = s.v;
  const checks = h.checks ? ui.rows(h.checks.rows.map((r) => ({ title: e(r.label), meta: fleetTone(r.status), detail: e(r.details) })), "no checks") : ui.empty("unknown (checking)");
  sec.add("Host", ui.kv([["mormo", `${e(h.version)}, started ${span(h.uptime)} ago`]]) + checks, h.checks ? `checked ${rel(h.checks.at, now, tz)}` : "");
}

/** The portal user's ops page: trading bot, host health, build status. No log, no links into owner pages. */
export function renderGuestOps(s: ReturnType<Ops["guestSnapshot"]>, o: { tz: string; user: string; refresh: boolean; nav?: ui.NavItem[] }): string {
  const { now } = s;
  const sec = sections();
  tradingSection(sec, s.trading, now, o.tz);
  hostSection(sec, s.host, now, o.tz);
  sec.add(
    "Builds",
    !s.builds.ok
      ? UNKNOWN
      : !s.builds.v
        ? ui.empty("no build pipeline on this server")
        : ui.rows(
            s.builds.v.map((b) => ({ title: `#${e(b.id)}`, meta: [e(b.status.replace("_", " ")), e(b.stage ?? ""), b.elapsed !== undefined && b.status === "building" ? span(b.elapsed) : ""].filter(Boolean).join(" · ") })),
            "no builds yet",
          ),
  );
  const toggle = o.refresh ? `<a href="?refresh=0">pause</a>` : `<a href="?">resume</a>`;
  return ui.page({
    title: "Mormo ops",
    h1: "Ops",
    kicker: "ops",
    // The app at / is the owner's; a portal user's way home is the portal's, and their nav lists
    // only their own areas.
    home: "/portal/",
    nav: o.nav?.length ? { items: o.nav, current: "ops_limited" } : undefined,
    topRight: toggle,
    lede: `${e(formatTime(now, o.tz))} · signed in as ${e(o.user)}`,
    refresh: o.refresh ? OPS_REFRESH_S : undefined,
    body: sec.html(),
  });
}
