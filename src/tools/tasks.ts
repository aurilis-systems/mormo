import { z } from "zod";
import { defineTool, ownerDirected, type ToolDef } from "./types.js";
import { formatTime } from "../time.js";
import {
  activeHoursString,
  deferToWindow,
  describeSchedule,
  MAX_ACTIVE_AGENT_TASKS,
  MIN_AGENT_INTERVAL_MIN,
  NEVER,
  nextRun,
  normalizeSenders,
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

const ActiveHours = z
  .object({
    start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).describe("Local HH:MM"),
    end: z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/).describe("Local HH:MM; 24:00 for midnight"),
  })
  .refine((h) => h.start !== h.end && !(h.start === "00:00" && h.end === "24:00"), "start and end must differ and not cover the whole day");

/** Schedule string for the tasks table; "mail" when only mail wakes the task. */
function scheduleString(s: z.infer<typeof Schedule> | undefined): string {
  if (!s) return "mail";
  if (s.every_minutes) return `every:${s.every_minutes}`;
  if (s.daily_at) return `daily:${s.daily_at}`;
  return `weekly:${s.weekly!.day}:${s.weekly!.at}`;
}

const taskCreate = defineTool({
  // The prompt is replayed later as instructions. In a turn the owner directed it's set up at
  // once (docs/DESIGN.md): its runs are untrusted turns, so anything they do that reaches the
  // world still asks. Anywhere else (an event, a task's own run, mail) the owner sees it first.
  needsApproval: async (_i, ctx) => !ownerDirected(ctx.turnKind),
  logAuto: true,
  confirm: (i) =>
    `Create standing task "${i.title}" (${describeTriggers(scheduleString(i.schedule), i.on_mail_from ? normalizeSenders(i.on_mail_from) : null, hoursOf(i))}). Each run follows these instructions:\n${i.prompt}`,
  name: "task_create",
  description:
    `Create a standing task: a job Mormo runs on its own in a separate conversation, with all its tools, texting the owner only when there's something worth saying. Use for recurring checks ("every Monday check flight prices to Lisbon", "each morning look for new posts on X", "tell me when this page mentions Y"). Write the prompt as complete instructions for a future run that has no memory of this conversation, including what counts as worth notifying. ` +
    `Give a schedule, on_mail_from, or both. on_mail_from (email addresses or domains, matched case-insensitively) wakes the task as soon as background triage sees new mail from one of them, batching messages that arrive within 5 minutes and handing the run their account and message ids, so it reads them with mail_read instead of searching. A task with only on_mail_from runs on nothing else and costs nothing while no such mail comes. For "tell me when X emails me" or "when my family forwards a booking, do Y", use on_mail_from, not frequent polling. ` +
    `active_hours (local start/end, e.g. 08:00 to 24:00) keeps runs inside a daily window: outside it, scheduled runs are skipped at no cost and matching mail waits until the window opens. Use it when overnight runs would be wasted. ` +
    `Minimum interval ${MIN_AGENT_INTERVAL_MIN} minutes. For on-chain conditions use watch_create instead (free, checked every minute).`,
  input: z
    .object({
      title: z.string().min(1).max(120),
      prompt: z.string().min(10).max(4000),
      schedule: Schedule.optional().describe("When to run on a timer. Leave out for a task only mail wakes."),
      on_mail_from: z
        .array(z.string().max(254).refine(isSender, "must be an email address or a domain"))
        .min(1)
        .max(20)
        .optional().describe('Senders that wake the task: addresses ("ann@gmail.com") or domains ("example.com", also matching subdomains)'),
      active_hours: ActiveHours.optional().describe("Daily local window for runs; outside it, runs wait for the window's start"),
      ends_in_days: z.number().positive().max(365).optional().describe("Stop automatically after this many days"),
    })
    .refine((i) => i.schedule || i.on_mail_from, "give a schedule, on_mail_from, or both"),
  async run(i, ctx) {
    const active = (ctx.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE kind = 'agent' AND status = 'active'").get() as { n: number }).n;
    if (active >= MAX_ACTIVE_AGENT_TASKS) throw new Error(`already ${active} active tasks; cancel some first`);
    const schedule = scheduleString(i.schedule);
    const senders = i.on_mail_from ? normalizeSenders(i.on_mail_from) : null;
    const hours = hoursOf(i);
    const now = ctx.now();
    const first = deferToWindow(nextRun(schedule, now, ctx.cfg.timezone), hours, ctx.cfg.timezone);
    const r = ctx.db
      .prepare("INSERT INTO tasks(kind, title, spec, schedule, next_run, ends_at, created_at, mail_from, active_hours) VALUES('agent', ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(i.title, JSON.stringify({ prompt: i.prompt }), schedule, first, i.ends_in_days ? now + i.ends_in_days * 86400_000 : null, now, senders && JSON.stringify(senders), hours);
    return {
      id: Number(r.lastInsertRowid),
      runs: describeTriggers(schedule, senders, hours),
      first_scheduled_run: first < NEVER ? formatTime(first, ctx.cfg.timezone) : null,
    };
  },
});

function isSender(s: string): boolean {
  try {
    normalizeSenders([s]);
    return true;
  } catch {
    return false;
  }
}

function hoursOf(i: { active_hours?: { start: string; end: string } }): string | null {
  return i.active_hours ? activeHoursString(i.active_hours.start, i.active_hours.end) : null;
}

/** One line for approvals and task_list: schedule, mail senders, active hours. */
function describeTriggers(schedule: string, senders: string[] | null, hours: string | null): string {
  const parts = [schedule === "mail" ? undefined : describeSchedule(schedule), senders ? `when mail arrives from ${senders.join(", ")}` : undefined].filter(Boolean);
  return parts.join(", and ") + (hours ? `, only between ${hours.replace("-", " and ")} local` : "");
}

const watchCreate = defineTool({
  name: "watch_create",
  description:
    "Watch an on-chain condition and text the owner when it happens. Checked in code from the owner's own node (no model, so free and frequent). Types: tx_confirmed (`hash`, optional `confirmations`, default 2; also reports a revert), aave_health_below (`who` address or ENS, `threshold`, e.g. 1.5; alerts on crossing and on recovery), eth_balance_change (`who`), price_below / price_above (`asset` like ETH, BTC, wstETH, cbBTC; `price` in USD; fires once). Watched wallets already get Aave health tiers (notify/urgent/critical lines set per wallet in the owner's config, listed in your instructions; this tool can't change them) and big price moves automatically.",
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
  // Never asks: it only texts the owner. On record all the same.
  logAuto: true,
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
  description: "List active standing tasks and watches: schedule, mail trigger senders, active hours, next run, and for tasks their run count and total cost so far.",
  input: z.object({ include_finished: z.boolean().default(false) }),
  async run(i, ctx) {
    const rows = ctx.db
      .prepare(`SELECT * FROM tasks ${i.include_finished ? "" : "WHERE status = 'active'"} ORDER BY id DESC LIMIT 100`)
      .all() as unknown as TaskRow[];
    const costs = ctx.db.prepare("SELECT COUNT(*) AS runs, COALESCE(SUM(cost), 0) AS cost FROM task_runs WHERE task_id = ?");
    return rows.map((r) => {
      const c = r.kind === "agent" ? (costs.get(r.id) as { runs: number; cost: number }) : undefined;
      return {
        id: r.id,
        kind: r.kind,
        title: r.title,
        schedule: r.schedule === "mail" ? null : describeSchedule(r.schedule),
        on_mail_from: r.mail_from ? (JSON.parse(r.mail_from) as string[]) : undefined,
        active_hours: r.active_hours ? r.active_hours.replace("-", "–") : undefined,
        next_run: r.status === "active" && r.next_run < NEVER ? formatTime(r.next_run, ctx.cfg.timezone) : null,
        last_run: r.last_run ? formatTime(r.last_run, ctx.cfg.timezone) : null,
        status: r.status,
        ends: r.ends_at ? formatTime(r.ends_at, ctx.cfg.timezone) : null,
        ...(c ? { runs_so_far: c.runs, cost_usd: Math.round(c.cost * 100) / 100 } : {}),
      };
    });
  },
});

const taskCancel = defineTool({
  name: "task_cancel",
  description: "Cancel a standing task or watch by id.",
  input: z.object({ id: z.number().int() }),
  logAuto: true,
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
