import type { DB } from "./db.js";
import { partsIn, zonedToUtc } from "./time.js";

// Every Claude call Mormo makes, with what it cost. Prices are per million tokens
// (Claude API list prices; fast mode is 2x). Web search is $10 per
// 1,000 searches; web fetch has no per-request fee.

export const USAGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  model TEXT NOT NULL,
  speed TEXT NOT NULL,
  input INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  output INTEGER NOT NULL,
  searches INTEGER NOT NULL,
  cost REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_at ON usage(at);
`;

export interface Rates {
  input: number;
  output: number;
  /** 5-minute cache writes: 1.25x input. */
  cacheWrite: number;
  /** 1-hour cache writes: 2x input. */
  cacheWrite1h: number;
  cacheRead: number;
}

const RATES: Record<string, Rates> = {
  "claude-opus-5-6": { input: 4, output: 20, cacheWrite: 5, cacheWrite1h: 8, cacheRead: 0.2 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheWrite: 2.5, cacheWrite1h: 4, cacheRead: 0.1 },
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheWrite1h: 8, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheWrite1h: 4, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheWrite1h: 0.2, cacheRead: 0.01 },
};

export const knownRates = (model: string): Rates | undefined => RATES[model];
/** For a model newer than this code (src/models.ts reads its prices from Anthropic's page). */
export function setRates(model: string, r: Rates): void {
  RATES[model] ??= r;
}
/** A model nobody has priced yet costs what the newest of its family does. */
function ratesFor(model: string): Rates {
  const family = /^claude-[a-z]+-/.exec(model)?.[0];
  return RATES[model] ?? Object.entries(RATES).find(([m]) => family && m.startsWith(family))?.[1] ?? RATES["claude-opus-5-6"]!;
}

export interface UsageLike {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  /** How the cache writes split by lifetime; without it they all count as 5-minute ones. */
  cache_creation?: { ephemeral_1h_input_tokens?: number | null } | null;
  cache_read_input_tokens?: number | null;
  server_tool_use?: { web_search_requests?: number | null } | null;
  speed?: string | null;
}

export function costOf(model: string, u: UsageLike): number {
  const r = ratesFor(model);
  const write = u.cache_creation_input_tokens ?? 0;
  const write1h = Math.min(u.cache_creation?.ephemeral_1h_input_tokens ?? 0, write);
  const mult = u.speed === "fast" ? 2 : 1;
  const tok =
    ((u.input_tokens ?? 0) * r.input +
      (u.output_tokens ?? 0) * r.output +
      (write - write1h) * r.cacheWrite +
      write1h * r.cacheWrite1h +
      (u.cache_read_input_tokens ?? 0) * r.cacheRead) /
    1e6;
  return tok * mult + (u.server_tool_use?.web_search_requests ?? 0) * 0.01;
}

/** `taskId` tags calls made by a standing-task run, so each task's cost can be reported. */
export function recordUsage(db: DB, kind: string, model: string, u: UsageLike, taskId: number | null = null): number {
  const cost = costOf(model, u);
  db.prepare(
    "INSERT INTO usage(at, kind, model, speed, input, cache_write, cache_read, output, searches, cost, task_id) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    Date.now(),
    kind,
    model,
    u.speed ?? "standard",
    u.input_tokens ?? 0,
    u.cache_creation_input_tokens ?? 0,
    u.cache_read_input_tokens ?? 0,
    u.output_tokens ?? 0,
    u.server_tool_use?.web_search_requests ?? 0,
    cost,
    taskId,
  );
  return cost;
}

/** Start of the local day containing `ms`. */
export function dayStart(ms: number, tz: string): number {
  const p = partsIn(ms, tz);
  return zonedToUtc(p.year, p.month, p.day, 0, 0, tz);
}

export function spendSince(db: DB, since: number): number {
  return (db.prepare("SELECT COALESCE(SUM(cost), 0) AS c FROM usage WHERE at >= ?").get(since) as { c: number }).c;
}

export function usageReport(db: DB, days: number, tz: string) {
  const since = dayStart(Date.now() - (days - 1) * 86400_000, tz);
  const rows = db
    .prepare("SELECT at, kind, cost, input + cache_write + cache_read AS ctx, output, searches FROM usage WHERE at >= ? ORDER BY at")
    .all(since) as { at: number; kind: string; cost: number; ctx: number; output: number; searches: number }[];
  const byDay = new Map<string, { cost: number; calls: number; byKind: Record<string, number> }>();
  for (const r of rows) {
    const p = partsIn(r.at, tz);
    const d = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
    const e = byDay.get(d) ?? { cost: 0, calls: 0, byKind: {} };
    e.cost += r.cost;
    e.calls++;
    e.byKind[r.kind] = (e.byKind[r.kind] ?? 0) + r.cost;
    byDay.set(d, e);
  }
  const total = rows.reduce((a, r) => a + r.cost, 0);
  const round = (n: number) => Math.round(n * 100) / 100;
  // Per standing task, from its logged runs; a run counts on the day it started.
  const tasks = db
    .prepare(
      `SELECT r.task_id, t.title, COUNT(*) AS runs, SUM(r.cost) AS cost, SUM(r.cause = 'mail') AS mail_runs
       FROM task_runs r LEFT JOIN tasks t ON t.id = r.task_id WHERE r.at >= ? GROUP BY r.task_id ORDER BY cost DESC`,
    )
    .all(since) as { task_id: number; title: string | null; runs: number; cost: number; mail_runs: number }[];
  return {
    days,
    total_usd: round(total),
    per_day: [...byDay].map(([day, e]) => ({
      day,
      usd: round(e.cost),
      calls: e.calls,
      by_kind: Object.fromEntries(Object.entries(e.byKind).map(([k, v]) => [k, round(v)])),
    })),
    biggest_calls: [...rows]
      .sort((a, b) => b.cost - a.cost)
      .slice(0, 3)
      .map((r) => ({ kind: r.kind, usd: round(r.cost), context_tokens: r.ctx, output_tokens: r.output, searches: r.searches })),
    per_task: tasks.map((t) => ({
      task_id: t.task_id,
      title: t.title ?? "(deleted)",
      runs: t.runs,
      mail_triggered_runs: t.mail_runs,
      usd: round(t.cost),
      usd_per_run: Math.round((t.cost / t.runs) * 1000) / 1000,
    })),
  };
}

/**
 * Spend for pasiphae-dash: calendar periods in the owner's zone, rolling windows,
 * projections and history. Projections add the average of the last 7 full days
 * (or of the days on record, if fewer) for the time left in the period, so they
 * hold steady through a day instead of swinging with the morning's first calls.
 * Cost is what Mormo itself calls the API for; self-edit builds (Claude Code) aren't in here.
 */
export function costSummary(db: DB, tz: string, now = Date.now()) {
  const DAY = 86400_000;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  // A local calendar day as UTC midnight of the same date: plain arithmetic, no DST surprises.
  const civil = (ms: number) => {
    const p = partsIn(ms, tz);
    return Date.UTC(p.year, p.month - 1, p.day);
  };
  const dayKey = (c: number) => new Date(c).toISOString().slice(0, 10);

  const first = (db.prepare("SELECT MIN(at) AS a FROM usage").get() as { a: number | null }).a;
  const p = partsIn(now, tz);
  const today = civil(now);
  const firstDay = first === null ? today : Math.max(civil(first), today - 400 * DAY);
  const [fy, fm, fd] = dayKey(firstDay).split("-").map(Number) as [number, number, number];
  const rows = db.prepare("SELECT at, kind, cost FROM usage WHERE at >= ? ORDER BY at").all(zonedToUtc(fy, fm, fd, 0, 0, tz)) as { at: number; kind: string; cost: number }[];

  const byDay = new Map<number, number>();
  const kinds = (since: number) => {
    const m = new Map<string, number>();
    for (const r of rows) if (r.at >= since) m.set(r.kind, (m.get(r.kind) ?? 0) + r.cost);
    return [...m].sort((a, b) => b[1] - a[1]).map(([kind, usd]) => ({ kind, usd: r2(usd) }));
  };
  for (const r of rows) {
    const c = civil(r.at);
    byDay.set(c, (byDay.get(c) ?? 0) + r.cost);
  }
  const sumDays = (from: number, to: number) => {
    let s = 0;
    for (let c = from; c <= to; c += DAY) s += byDay.get(c) ?? 0;
    return s;
  };
  const rolling = (ms: number) => rows.reduce((s, r) => (r.at >= now - ms ? s + r.cost : s), 0);

  const startOfToday = dayStart(now, tz);
  const endOfToday = zonedToUtc(p.year, p.month, p.day + 1, 0, 0, tz);
  const left = Math.max(0, (endOfToday - now) / (endOfToday - startOfToday));
  const todaySoFar = byDay.get(today) ?? 0;

  // Basis: the last 7 full days, or as many as there are.
  const basisFrom = Math.max(firstDay, today - 7 * DAY);
  const basisDays = Math.round((today - basisFrom) / DAY);
  const elapsed = 1 - left;
  const avgDay = basisDays > 0 ? sumDays(basisFrom, today - DAY) / basisDays : elapsed > 0.05 ? todaySoFar / elapsed : todaySoFar;

  const weekOffset = (p.weekday + 6) % 7; // Monday-based
  const weekStart = today - weekOffset * DAY;
  const monthStart = Date.UTC(p.year, p.month - 1, 1);
  const daysInMonth = new Date(Date.UTC(p.year, p.month, 0)).getUTCDate();
  const week = sumDays(weekStart, today);
  const month = sumDays(monthStart, today);

  const daily = [];
  for (let c = Math.max(firstDay, today - 89 * DAY); c <= today; c += DAY) daily.push({ day: dayKey(c), usd: r2(byDay.get(c) ?? 0) });
  const weekly = [];
  for (let w = weekStart - 11 * 7 * DAY; w <= weekStart; w += 7 * DAY) {
    if (w + 6 * DAY < firstDay) continue;
    weekly.push({ week: dayKey(w), usd: r2(sumDays(w, w + 6 * DAY)) });
  }
  const monthly = new Map<string, number>();
  for (const [c, usd] of [...byDay].sort((a, b) => a[0] - b[0])) monthly.set(dayKey(c).slice(0, 7), (monthly.get(dayKey(c).slice(0, 7)) ?? 0) + usd);

  return {
    since: first,
    timezone: tz,
    today_usd: r2(todaySoFar),
    yesterday_usd: r2(byDay.get(today - DAY) ?? 0),
    week_usd: r2(week),
    month_usd: r2(month),
    last_hour_usd: r2(rolling(3600_000)),
    last_24h_usd: r2(rolling(DAY)),
    last_7d_usd: r2(rolling(7 * DAY)),
    last_30d_usd: r2(rolling(30 * DAY)),
    all_time_usd: r2(spendSince(db, 0)),
    avg_day_usd: r2(avgDay),
    basis_days: basisDays,
    projected: {
      today_usd: r2(todaySoFar + avgDay * left),
      week_usd: r2(week + avgDay * (left + 6 - weekOffset)),
      month_usd: r2(month + avgDay * (left + daysInMonth - p.day)),
      per_30_days_usd: r2(avgDay * 30),
    },
    by_kind_today: kinds(startOfToday),
    by_kind_7d: kinds(now - 7 * DAY),
    daily,
    weekly,
    monthly: [...monthly].map(([m, usd]) => ({ month: m, usd: r2(usd) })),
  };
}
