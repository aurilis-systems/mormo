import { z } from "zod";
import { defineTool, type ToolDef } from "./types.js";
import { formatLocal } from "../time.js";
import {
  describeSchedule,
  MAX_ACTIVE_AGENT_TASKS,
  MIN_AGENT_INTERVAL_MIN,
  nextRun,
  watchInterval,
  type TaskRow,
  type WatchSpec,
} from "../proactive/tasks.js";

const Schedule = z
  .object({
    every_minutes: z.number().int().min(MIN_AGENT_INTERVAL_MIN).optional(),
    daily_at: z.string().regex(/^\d{2}:\d{2}$/).optional().describe("Local time HH:MM"),
    weekly: z.object({ day: z.enum(["sun", "mon", "tue", "wed", "thu", "fri", "sat"]), at: z.string().regex(/^\d{2}:\d{2}$/) }).optional(),
  })
  .refine((s) => [s.every_minutes, s.daily_at, s.weekly].filter((x) => x !== undefined).length === 1, "give exactly one of every_minutes, daily_at, weekly");

function scheduleString(s: z.infer<typeof Schedule>): string {
  if (s.every_minutes) return `every:${s.every_minutes}`;
  if (s.daily_at) return `daily:${s.daily_at}`;
  return `weekly:${s.weekly!.day}:${s.weekly!.at}`;
}

const taskCreate = defineTool({
  // The prompt is replayed later as instructions; if private data is around, the owner sees it first.
  autoApproveWhenNoPrivateData: true,
  confirm: (i) => `Create standing task "${i.title}" (${describeSchedule(scheduleString(i.schedule))}). Each run follows these instructions:\n${i.prompt}`,
  name: "task_create",
  description: `Create a standing task: a job Mormo runs on its own schedule in a separate conversation, with all its tools, texting the owner only when there's something worth saying. Use for recurring checks ("every Monday check flight prices to Lisbon", "each morning look for new posts on X", "tell me when this page mentions Y"). Write the prompt as complete instructions for a future run that has no memory of this conversation, including what counts as worth notifying. Minimum interval ${MIN_AGENT_INTERVAL_MIN} minutes. For on-chain conditions use watch_create instead (free, checked every minute).`,
  input: z.object({
    title: z.string().min(1).max(120),
    prompt: z.string().min(10).max(4000),
    schedule: Schedule,
    ends_in_days: z.number().positive().max(365).optional().describe("Stop automatically after this many days"),
  }),
  async run(i, ctx) {
    const active = (ctx.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE kind = 'agent' AND status = 'active'").get() as { n: number }).n;
    if (active >= MAX_ACTIVE_AGENT_TASKS) throw new Error(`already ${active} active tasks; cancel some first`);
    const schedule = scheduleString(i.schedule);
    const now = ctx.now();
    const first = nextRun(schedule, now, ctx.cfg.timezone);
    const r = ctx.db
      .prepare("INSERT INTO tasks(kind, title, spec, schedule, next_run, ends_at, created_at) VALUES('agent', ?, ?, ?, ?, ?, ?)")
      .run(i.title, JSON.stringify({ prompt: i.prompt }), schedule, first, i.ends_in_days ? now + i.ends_in_days * 86400_000 : null, now);
    return { id: Number(r.lastInsertRowid), schedule: describeSchedule(schedule), first_run: formatLocal(first, ctx.cfg.timezone) };
  },
});

const watchCreate = defineTool({
  name: "watch_create",
  description:
    "Watch an on-chain condition and text the owner when it happens. Checked in code from the owner's own node (no model, so free and frequent). Types: tx_confirmed (`hash`, optional `confirmations`, default 2; also reports a revert), aave_health_below (`who` address or ENS, `threshold`, e.g. 1.5; alerts on crossing and on recovery), eth_balance_change (`who`), price_below / price_above (`asset` like ETH, BTC, wstETH, cbBTC; `price` in USD; fires once). Watched wallets already get Aave health tiers and big price moves automatically.",
  input: z.object({
    type: z.enum(["tx_confirmed", "aave_health_below", "eth_balance_change", "price_below", "price_above"]),
    asset: z.string().optional(),
    price: z.number().positive().optional(),
    hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
    who: z.string().optional(),
    threshold: z.number().gt(1).lt(10).optional(),
    confirmations: z.number().int().min(1).max(64).optional(),
    ends_in_days: z.number().positive().max(365).optional(),
  }),
  async run(i, ctx) {
    if (!ctx.chain) throw new Error("no Ethereum node configured");
    let spec: WatchSpec, title: string;
    if (i.type === "tx_confirmed") {
      if (!i.hash) throw new Error("tx_confirmed needs hash");
      spec = { type: "tx_confirmed", hash: i.hash, confirmations: i.confirmations ?? 2 };
      title = `tx ${i.hash.slice(0, 10)}… confirmed`;
    } else if (i.type === "aave_health_below") {
      if (!i.who || !i.threshold) throw new Error("aave_health_below needs who and threshold");
      // Resolve ENS once and watch the address, so a name repointed later can't redirect the watch.
      spec = { type: "aave_health_below", who: (await ctx.chain.resolve(i.who)).address, threshold: i.threshold };
      title = `Aave HF of ${i.who} < ${i.threshold}`;
    } else if (i.type === "price_below" || i.type === "price_above") {
      if (!i.asset || !i.price) throw new Error(`${i.type} needs asset and price`);
      if (!ctx.priceOf) throw new Error("price sources aren't available");
      await ctx.priceOf(i.asset);
      spec = { type: i.type, asset: i.asset, price: i.price };
      title = `${i.asset} ${i.type === "price_below" ? "below" : "above"} $${i.price}`;
    } else {
      if (!i.who) throw new Error("eth_balance_change needs who");
      spec = { type: "eth_balance_change", who: (await ctx.chain.resolve(i.who)).address };
      title = `ETH balance of ${i.who} changes`;
    }
    const now = ctx.now();
    // tx watches expire after 3 days by default so a never-mined tx doesn't poll forever.
    const days = i.ends_in_days ?? (i.type === "tx_confirmed" ? 3 : undefined);
    const r = ctx.db
      .prepare("INSERT INTO tasks(kind, title, spec, schedule, next_run, ends_at, created_at) VALUES('watch', ?, ?, ?, ?, ?, ?)")
      .run(title, JSON.stringify(spec), watchInterval(spec), now, days ? now + days * 86400_000 : null, now);
    return { id: Number(r.lastInsertRowid), title };
  },
});

const taskList = defineTool({
  readsPrivateData: true,
  name: "task_list",
  description: "List active standing tasks and watches.",
  input: z.object({ include_finished: z.boolean().default(false) }),
  async run(i, ctx) {
    const rows = ctx.db
      .prepare(`SELECT * FROM tasks ${i.include_finished ? "" : "WHERE status = 'active'"} ORDER BY id DESC LIMIT 100`)
      .all() as unknown as TaskRow[];
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      title: r.title,
      schedule: describeSchedule(r.schedule),
      next_run: r.status === "active" ? formatLocal(r.next_run, ctx.cfg.timezone) : null,
      last_run: r.last_run ? formatLocal(r.last_run, ctx.cfg.timezone) : null,
      status: r.status,
      ends: r.ends_at ? formatLocal(r.ends_at, ctx.cfg.timezone) : null,
    }));
  },
});

const taskCancel = defineTool({
  name: "task_cancel",
  description: "Cancel a standing task or watch by id.",
  input: z.object({ id: z.number().int() }),
  async run(i, ctx) {
    const r = ctx.db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ? AND status = 'active'").run(i.id);
    if (!r.changes) throw new Error(`no active task ${i.id}`);
    return { cancelled: i.id };
  },
});

const taskMemory = defineTool({
  name: "task_memory",
  description:
    "Inside a standing-task run only: replace that task's memory, the short notes the next run will see (e.g. the last price, the newest item already reported). Keep it under 2000 characters.",
  input: z.object({ task_id: z.number().int(), memory: z.string().max(2000) }),
  async run(i, ctx) {
    const r = ctx.db.prepare("UPDATE tasks SET memory = ? WHERE id = ? AND kind = 'agent'").run(i.memory, i.task_id);
    if (!r.changes) throw new Error(`no agent task ${i.task_id}`);
    return { saved: true };
  },
});

export const TASK_TOOLS: ToolDef[] = [taskCreate, watchCreate, taskList, taskCancel, taskMemory] as ToolDef[];
