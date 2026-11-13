import type { DB } from "./db.js";
import { partsIn, zonedToUtc } from "./time.js";

// Every Claude call Mormo makes, with what it cost. Prices are per million tokens
// (Claude API list prices; fast mode is 2x on Opus 5.5). Web search is $10 per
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

interface Rates {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

const RATES: Record<string, Rates> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
};

export interface UsageLike {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  server_tool_use?: { web_search_requests?: number | null } | null;
  speed?: string | null;
}

export function costOf(model: string, u: UsageLike): number {
  const r = RATES[model] ?? RATES["claude-opus-5-5"]!;
  const mult = u.speed === "fast" ? 2 : 1;
  const tok =
    ((u.input_tokens ?? 0) * r.input +
      (u.output_tokens ?? 0) * r.output +
      (u.cache_creation_input_tokens ?? 0) * r.cacheWrite +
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
