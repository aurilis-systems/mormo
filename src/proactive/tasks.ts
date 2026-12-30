import type { DB } from "../db.js";
import { inWindow, nextLocalTime, partsIn } from "../time.js";
import type { Chain } from "../integrations/chain.js";

// Standing tasks: work Mormo does on its own schedule.
//
// - agent tasks: a prompt run on a schedule in an isolated conversation. Each
//   task carries a small `memory` string between runs so "tell me when X
//   changes" works. The run replies NOTHING when there's nothing to say.
// - watches: deterministic checks in code, no model involved, so they're free
//   and can run every minute (a transaction confirming, an Aave health factor
//   dropping, an address's balance changing).
//
// An agent task can also be woken by mail: `mail_from` lists senders (addresses or
// domains), and new mail from one of them, seen by background triage, queues a run
// that is handed the message ids. `active_hours` keeps runs inside a local window;
// outside it they're skipped in code (no model call) and deferred to its start.

export const TASK_SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('agent','watch')),
  title TEXT NOT NULL,
  spec TEXT NOT NULL,
  schedule TEXT NOT NULL,
  next_run INTEGER NOT NULL,
  last_run INTEGER,
  last_result TEXT,
  memory TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT '{}',
  ends_at INTEGER,
  failures INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','done','cancelled')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_due ON tasks(status, next_run);
-- Mail that woke (or will wake) a task. The key makes each message trigger a task
-- at most once; run_at is set when a run picks it up.
CREATE TABLE IF NOT EXISTS task_mail (
  task_id INTEGER NOT NULL,
  account TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  subject TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  queued_at INTEGER NOT NULL,
  run_at INTEGER,
  PRIMARY KEY (task_id, account, message_id)
);
-- One row per agent-task run that reached the model, with what it cost.
CREATE TABLE IF NOT EXISTS task_runs (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  cause TEXT NOT NULL,
  cost REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS task_runs_task ON task_runs(task_id, at);
-- What each run told the owner, in full: its card links here (src/details.ts). Quiet runs have no row.
CREATE TABLE IF NOT EXISTS task_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  result TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS task_results_task ON task_results(task_id, id);
`;

export const MIN_AGENT_INTERVAL_MIN = 15;
export const MAX_ACTIVE_AGENT_TASKS = 25;
/** next_run of a task with no schedule of its own (mail-only): never due by time. */
export const NEVER = 8.64e15;
/** Matching mail waits this long after the first message, so a burst becomes one run. */
export const MAIL_DEBOUNCE_MS = 5 * 60_000;
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export interface TaskRow {
  id: number;
  kind: "agent" | "watch";
  title: string;
  spec: string;
  schedule: string;
  next_run: number;
  last_run: number | null;
  last_result: string | null;
  memory: string;
  state: string;
  ends_at: number | null;
  failures: number;
  status: string;
  /** JSON array of lowercased sender addresses or domains, or null. */
  mail_from: string | null;
  /** "HH:MM-HH:MM" local, or null for any time. */
  active_hours: string | null;
}

/**
 * Schedules: "every:<minutes>", "daily:HH:MM", "weekly:<sun..sat>:HH:MM"
 * (local time in `tz`), or "mail" for a task only mail wakes (never due by time).
 * Returns the next run strictly after `after`.
 */
export function nextRun(schedule: string, after: number, tz: string): number {
  let m: RegExpExecArray | null;
  if (schedule === "mail") return NEVER;
  if ((m = /^every:(\d+)$/.exec(schedule)) && Number(m[1]) > 0) return after + Number(m[1]) * 60_000;
  if ((m = /^daily:(\d{2}:\d{2})$/.exec(schedule))) return nextLocalTime(after, m[1]!, tz);
  if ((m = /^weekly:(sun|mon|tue|wed|thu|fri|sat):(\d{2}:\d{2})$/.exec(schedule))) {
    const day = WEEKDAYS.indexOf(m[1]!);
    let t = nextLocalTime(after, m[2]!, tz);
    for (let i = 0; i < 7 && partsIn(t, tz).weekday !== day; i++) t = nextLocalTime(t, m[2]!, tz);
    return t;
  }
  throw new Error(`bad schedule ${schedule}`);
}

export function describeSchedule(schedule: string): string {
  if (schedule === "mail") return "only when matching mail arrives";
  if (schedule.startsWith("every:")) {
    const m = Number(schedule.slice(6));
    return m % 1440 === 0 ? `every ${m / 1440} day(s)` : m % 60 === 0 ? `every ${m / 60}h` : `every ${m} min`;
  }
  if (schedule.startsWith("daily:")) return `daily at ${schedule.slice(6)}`;
  if (schedule.startsWith("weekly:")) {
    const [d, ...t] = schedule.slice(7).split(":");
    return `${d} at ${t.join(":")}`;
  }
  return schedule;
}

// ── Active hours ────────────────────────────────────────────────────────────

/** "HH:MM-HH:MM" from a start and end; end may be 24:00. Throws on an empty or all-day window. */
export function activeHoursString(start: string, end: string): string {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(start)) throw new Error(`bad active_hours start ${start}`);
  if (!/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/.test(end)) throw new Error(`bad active_hours end ${end}`);
  if (start === end || (start === "00:00" && end === "24:00")) throw new Error("active_hours start and end must differ and not cover the whole day");
  return `${start}-${end}`;
}

/** Whether `at` falls inside the window (always, without one). Windows may wrap past midnight. */
export function inActiveHours(at: number, hours: string | null, tz: string): boolean {
  if (!hours) return true;
  const [start, end] = hours.split("-") as [string, string];
  return inWindow(at, tz, start, end);
}

/** `at`, or the window's next start if `at` falls outside it. */
export function deferToWindow(at: number, hours: string | null, tz: string): number {
  if (!hours || at >= NEVER || inActiveHours(at, hours, tz)) return at;
  return nextLocalTime(at, hours.split("-")[0]!, tz);
}

// ── Mail triggers ───────────────────────────────────────────────────────────

/** The bare, lowercased address in a From header ("Ann <Ann@x.com>" → "ann@x.com"). */
export function senderAddress(from: string): string {
  const m = /<([^<>\s]+@[^<>\s]+)>/.exec(from) ?? /([^\s<>"]+@[^\s<>"]+)/.exec(from);
  return (m ? m[1]! : from).trim().toLowerCase();
}

/** Normalize on_mail_from entries: lowercased, a domain's leading "@" dropped, duplicates removed. */
export function normalizeSenders(list: string[]): string[] {
  const out = list.map((s) => s.trim().toLowerCase().replace(/^@/, ""));
  for (const s of out) {
    if (!/^([^@\s<>]+@)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s)) throw new Error(`"${s}" isn't an email address or domain`);
  }
  return [...new Set(out)];
}

/**
 * Whether a From header matches any pattern: an address matches exactly, a domain
 * matches that domain and its subdomains. Case-insensitive. Only the address counts,
 * never the display name. From headers can be forged, which is acceptable here: a match
 * only wakes the task, the run still treats the mail as untrusted, and a sender DMARC
 * doesn't back is marked as not verified (triggerSender).
 */
export function senderMatches(patterns: string[], from: string): boolean {
  const addr = senderAddress(from);
  const domain = addr.split("@")[1] ?? "";
  return patterns.some((p) => (p.includes("@") ? addr === p : domain === p || domain.endsWith(`.${p}`)));
}

export interface IncomingMail {
  account: string;
  id: string;
  from: string;
  subject: string;
  date: number;
  /** Whether the receiving server's DMARC verdict backs the From domain; undefined when there's no verdict to read. */
  verified?: boolean;
}

/** What a run sees as the sender: the From header, marked when DMARC says it may be forged. */
export function triggerSender(m: Pick<IncomingMail, "from" | "verified">): string {
  return m.verified === false ? `${m.from} (sender not verified: DMARC didn't pass)` : m.from;
}

export interface MailTrigger {
  account: string;
  message_id: string;
  sender: string;
  subject: string;
  received_at: number;
}

/**
 * When a task should next run: its schedule, or its pending mail once debounced if
 * that's sooner, moved to the start of its active hours if it falls outside them.
 */
export function plannedRun(db: DB, t: Pick<TaskRow, "id" | "schedule" | "active_hours">, after: number, tz: string): number {
  let at = nextRun(t.schedule, after, tz);
  const first = (db.prepare("SELECT MIN(queued_at) AS q FROM task_mail WHERE task_id = ? AND run_at IS NULL").get(t.id) as { q: number | null }).q;
  if (first !== null) at = Math.min(at, Math.max(first + MAIL_DEBOUNCE_MS, after));
  return deferToWindow(at, t.active_hours, tz);
}

/**
 * Queue new mail for the active agent tasks watching its sender, and bring each
 * woken task's next run forward. A message already queued for a task is ignored,
 * so the same message never triggers a task twice. Returns the woken task ids.
 */
export function queueMailTriggers(db: DB, mail: IncomingMail[], now: number, tz: string): number[] {
  if (!mail.length) return [];
  const tasks = db
    .prepare("SELECT * FROM tasks WHERE kind = 'agent' AND status = 'active' AND mail_from IS NOT NULL AND (ends_at IS NULL OR ends_at > ?)")
    .all(now) as unknown as TaskRow[];
  const ins = db.prepare(
    "INSERT OR IGNORE INTO task_mail(task_id, account, message_id, sender, subject, received_at, queued_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
  );
  const woken: number[] = [];
  for (const t of tasks) {
    const patterns = JSON.parse(t.mail_from!) as string[];
    let added = 0;
    for (const m of mail) {
      if (senderMatches(patterns, m.from)) added += Number(ins.run(t.id, m.account, m.id, triggerSender({ from: m.from.slice(0, 300), verified: m.verified }), m.subject.slice(0, 300), m.date || now, now).changes);
    }
    if (!added) continue;
    // Debounced from the first pending message, so a steady trickle can't keep pushing the run back.
    const at = Math.min(t.next_run, plannedRun(db, t, now, tz));
    db.prepare("UPDATE tasks SET next_run = ? WHERE id = ? AND status = 'active'").run(at, t.id);
    woken.push(t.id);
  }
  return woken;
}

/** Hand all of a task's pending mail to the run starting now. */
export function takeMailTriggers(db: DB, taskId: number, now: number): MailTrigger[] {
  const rows = db
    .prepare("SELECT account, message_id, sender, subject, received_at FROM task_mail WHERE task_id = ? AND run_at IS NULL ORDER BY received_at")
    .all(taskId) as unknown as MailTrigger[];
  db.prepare("UPDATE task_mail SET run_at = ? WHERE task_id = ? AND run_at IS NULL").run(now, taskId);
  return rows;
}

/** Log a run that reached the model, with its cost (the usage rows tagged with the task since it started). */
export function recordTaskRun(db: DB, taskId: number, started: number, cause: string): number {
  const cost = (db.prepare("SELECT COALESCE(SUM(cost), 0) AS c FROM usage WHERE task_id = ? AND at >= ?").get(taskId, started) as { c: number }).c;
  db.prepare("INSERT INTO task_runs(task_id, at, cause, cost) VALUES(?, ?, ?, ?)").run(taskId, started, cause, cost);
  return cost;
}

/** Far past any real reply; a cut is marked. */
const MAX_RESULT = 200_000;

/** Keep what a run told the owner; returns the run's number for its card's link. */
export function saveTaskResult(db: DB, taskId: number, at: number, result: string): number {
  const text = result.length > MAX_RESULT ? `${result.slice(0, MAX_RESULT)}\n[cut at ${MAX_RESULT} characters]` : result;
  return Number(db.prepare("INSERT INTO task_results(task_id, at, result) VALUES(?, ?, ?)").run(taskId, at, text).lastInsertRowid);
}

// ── Watches ─────────────────────────────────────────────────────────────────

export type WatchSpec =
  | { type: "tx_confirmed"; hash: string; confirmations: number }
  | { type: "aave_health_below"; who: string; threshold: number }
  | { type: "eth_balance_change"; who: string }
  | { type: "price_below"; asset: string; price: number }
  | { type: "price_above"; asset: string; price: number };

export interface WatchOutcome {
  /** Text for the owner, if this check should notify. */
  notify?: string;
  /** Watch is finished and should stop. */
  done?: boolean;
  state: Record<string, unknown>;
}

export function watchInterval(spec: WatchSpec): string {
  return spec.type === "tx_confirmed" || spec.type.startsWith("price_") ? "every:1" : "every:5";
}

export interface WatchDeps {
  chain: Chain;
  priceOf?: (symbol: string) => Promise<number>;
}

export async function checkWatch(deps: WatchDeps | Chain, spec: WatchSpec, state: Record<string, unknown>): Promise<WatchOutcome> {
  const { chain, priceOf } = "client" in deps ? { chain: deps, priceOf: undefined } : deps;
  switch (spec.type) {
    case "price_below":
    case "price_above": {
      if (!priceOf) return { state };
      const p = await priceOf(spec.asset);
      const hit = spec.type === "price_below" ? p < spec.price : p > spec.price;
      // One-shot: fires once when the level is crossed, then the watch is done.
      if (hit)
        return {
          notify: `📈 ${spec.asset} is ${spec.type === "price_below" ? "below" : "above"} $${spec.price.toLocaleString("en-US")}: now $${p.toLocaleString("en-US", { maximumFractionDigits: 2 })}`,
          done: true,
          state: { last: p },
        };
      return { state: { last: p } };
    }
    case "tx_confirmed": {
      const r = (await chain.tx(spec.hash)) as { found: boolean; status?: string; confirmations?: number; block?: number; fee_eth?: string };
      if (r.found && r.status === "reverted") return { notify: `❌ Transaction failed (reverted) in block ${r.block}: ${spec.hash}`, done: true, state };
      if (r.found && r.status === "success" && (r.confirmations ?? 0) >= spec.confirmations)
        return { notify: `✅ Transaction confirmed (${r.confirmations} confirmations, block ${r.block}, fee ${r.fee_eth} ETH)\nhttps://etherscan.io/tx/${spec.hash}`, done: true, state };
      return { state: { ...state, seen: r.found || state.seen === true } };
    }
    case "aave_health_below": {
      const r = await chain.aaveHealth(spec.who);
      const hf = r.health_factor === null ? Infinity : Number(r.health_factor);
      const below = state.below === true;
      if (!below && hf < spec.threshold)
        return {
          notify: `⚠️ Aave health factor for ${spec.who} is ${hf.toFixed(3)}, below your ${spec.threshold} alert (debt $${Number(r.debt_usd).toFixed(0)}, collateral $${Number(r.collateral_usd).toFixed(0)}).`,
          state: { below: true, last: hf },
        };
      // Re-arm only once it has recovered with some margin, so it doesn't flap.
      if (below && hf > spec.threshold * 1.05) return { notify: `Aave health factor for ${spec.who} recovered to ${hf === Infinity ? "∞ (no debt)" : hf.toFixed(3)}.`, state: { below: false, last: hf } };
      return { state: { ...state, last: hf } };
    }
    case "eth_balance_change": {
      const r = await chain.account(spec.who);
      if (state.eth === undefined) return { state: { eth: r.eth } };
      if (r.eth !== state.eth) {
        const delta = Number(r.eth) - Number(state.eth);
        return { notify: `💸 ETH balance of ${spec.who} changed by ${delta > 0 ? "+" : ""}${delta.toFixed(6)} to ${Number(r.eth).toFixed(6)} ETH.`, state: { eth: r.eth } };
      }
      return { state };
    }
  }
}

export function dueTasks(db: DB, now: number): TaskRow[] {
  return db
    // Expired tasks count as due too, so a mail-only task (never due by time) still ends.
    .prepare("SELECT * FROM tasks WHERE status = 'active' AND (next_run <= ? OR ends_at <= ?) ORDER BY next_run LIMIT 20")
    .all(now, now) as unknown as TaskRow[];
}
