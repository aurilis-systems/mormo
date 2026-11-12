import type { DB } from "../db.js";
import { nextLocalTime, partsIn } from "../time.js";
import type { Chain } from "../integrations/chain.js";

// Standing tasks: work Mormo does on its own schedule.
//
// - agent tasks: a prompt run on a schedule in an isolated conversation. Each
//   task carries a small `memory` string between runs so "tell me when X
//   changes" works. The run replies NOTHING when there's nothing to say.
// - watches: deterministic checks in code, no model involved, so they're free
//   and can run every minute (a transaction confirming, an Aave health factor
//   dropping, an address's balance changing).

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
`;

export const MIN_AGENT_INTERVAL_MIN = 15;
export const MAX_ACTIVE_AGENT_TASKS = 25;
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
}

/**
 * Schedules: "every:<minutes>", "daily:HH:MM", "weekly:<sun..sat>:HH:MM"
 * (local time in `tz`). Returns the next run strictly after `after`.
 */
export function nextRun(schedule: string, after: number, tz: string): number {
  let m: RegExpExecArray | null;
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
    .prepare("SELECT * FROM tasks WHERE status = 'active' AND next_run <= ? ORDER BY next_run LIMIT 20")
    .all(now) as unknown as TaskRow[];
}
