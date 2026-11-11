import Anthropic from "@anthropic-ai/sdk";
import type { Config } from "../config.js";
import { kvGet, kvSet, type DB } from "../db.js";
import { asMessage, type Agent } from "../agent/agent.js";
import type { MailAccount } from "../integrations/mail.js";
import type { Share } from "../share.js";
import type { Chain } from "../integrations/chain.js";
import { checkWatch, dueTasks, nextRun, type TaskRow, type WatchSpec } from "./tasks.js";
import { formatAlert, runTriage } from "./triage.js";
import { inWindow, nextOccurrence, partsIn, zonedToUtc, type Repeat } from "../time.js";
import { log } from "../log.js";

// The heartbeat: fires reminders, runs mail triage, and sends the morning brief.
// All work that touches the conversation goes through `serial`, so a reminder
// can't interleave with a turn that's mid-way through tool calls.

export interface SchedulerDeps {
  cfg: Config;
  db: DB;
  agent: Agent;
  mail: MailAccount[];
  share?: Share;
  chain?: Chain;
  send: (text: string) => Promise<void>;
  serial: <T>(fn: () => Promise<T>) => Promise<T>;
  onError: (where: string, e: unknown) => void;
}

export class Scheduler {
  private timer: NodeJS.Timeout | undefined;
  private triageRunning = false;
  private client = new Anthropic();
  private labels: Map<string, string>;

  constructor(private d: SchedulerDeps) {
    this.labels = new Map(d.mail.map((a) => [a.name, a.label]));
  }

  start(): void {
    const tick = () => {
      this.tick().catch((e) => this.d.onError("scheduler", e));
      this.timer = setTimeout(tick, 15_000);
    };
    this.timer = setTimeout(tick, 3_000);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
  }

  private async tick(): Promise<void> {
    await this.reminders();
    await this.brief();
    await this.sweepShares();
    void this.runTasks();
    void this.maybeTriage();
  }

  private async reminders(): Promise<void> {
    const { db, cfg } = this.d;
    const due = db
      .prepare("SELECT id, text, due_at, repeat FROM reminders WHERE status = 'pending' AND due_at <= ? ORDER BY due_at LIMIT 20")
      .all(Date.now()) as { id: number; text: string; due_at: number; repeat: Repeat | null }[];
    for (const r of due) {
      // Advance state first so a crash can't double-send.
      if (r.repeat) {
        let next = nextOccurrence(r.due_at, r.repeat, cfg.timezone);
        while (next <= Date.now()) next = nextOccurrence(next, r.repeat, cfg.timezone);
        db.prepare("UPDATE reminders SET due_at = ? WHERE id = ?").run(next, r.id);
      } else {
        db.prepare("UPDATE reminders SET status = 'done' WHERE id = ?").run(r.id);
      }
      const late = Date.now() - r.due_at > 10 * 60_000 ? " (late: Mormo was offline)" : "";
      await this.d.send(`⏰ ${r.text}${late}`);
      await this.d.serial(async () => this.d.agent.recordEvent(`Reminder ${r.id} was delivered to the owner: "${r.text}"`));
    }
  }

  private tasksRunning = false;

  /** Due watches run inline (cheap); agent tasks run one at a time in isolation. */
  private async runTasks(): Promise<void> {
    if (this.tasksRunning) return;
    this.tasksRunning = true;
    try {
      for (const t of dueTasks(this.d.db, Date.now())) {
        if (t.ends_at && t.ends_at <= Date.now()) {
          this.d.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(t.id);
          continue;
        }
        await this.runTask(t);
      }
    } catch (e) {
      this.d.onError("tasks", e);
    } finally {
      this.tasksRunning = false;
    }
  }

  private async runTask(t: TaskRow): Promise<void> {
    const { db, cfg } = this.d;
    const now = Date.now();
    // Schedule the next run first, so a crash or slow run can't double-fire.
    db.prepare("UPDATE tasks SET next_run = ?, last_run = ? WHERE id = ?").run(nextRun(t.schedule, now, cfg.timezone), now, t.id);
    try {
      if (t.kind === "watch") {
        if (!this.d.chain) return;
        const out = await checkWatch(this.d.chain, JSON.parse(t.spec) as WatchSpec, JSON.parse(t.state));
        db.prepare("UPDATE tasks SET state = ?, failures = 0, status = ? WHERE id = ?").run(JSON.stringify(out.state), out.done ? "done" : "active", t.id);
        if (out.notify) {
          await this.d.send(out.notify);
          await this.d.serial(async () => this.d.agent.recordEvent(`Watch ${t.id} ("${t.title}") fired and Mormo texted the owner: ${out.notify}`));
        }
        return;
      }
      const spec = JSON.parse(t.spec) as { prompt: string };
      log.info("task: running", { id: t.id });
      const res = await this.d.agent.isolatedTurn(
        `Standing task #${t.id} "${t.title}".\n\nInstructions:\n${spec.prompt}\n\nTask memory from earlier runs: ${t.memory || "(none yet)"}\n\n` +
          `Do the task now with your tools. If future runs need to remember something (the last value seen, items already reported), save it with task_memory (task_id ${t.id}). ` +
          `Then reply with the text message to send the owner. If nothing is worth telling them this time, reply with exactly NOTHING.`,
      );
      const reply = res.reply.trim();
      db.prepare("UPDATE tasks SET last_result = ?, failures = 0 WHERE id = ?").run(reply.slice(0, 2000), t.id);
      const quiet = !reply || /^NOTHING\.?$/i.test(reply);
      if (!quiet || res.notices.length) {
        await this.d.send(asMessage({ reply: quiet ? `🔁 ${t.title}` : `🔁 ${t.title}\n${reply}`, notices: res.notices }));
      }
      if (!quiet) {
        await this.d.serial(async () => this.d.agent.recordEvent(`Standing task ${t.id} ("${t.title}") ran and Mormo texted the owner:\n${reply.slice(0, 1500)}`, { private: true }));
      }
    } catch (e) {
      const failures = t.failures + 1;
      db.prepare("UPDATE tasks SET failures = ? WHERE id = ?").run(failures, t.id);
      this.d.onError(`task ${t.id}`, e);
      if (failures === 3) await this.d.send(`Standing task "${t.title}" (#${t.id}) has failed 3 times in a row: ${e instanceof Error ? e.message.slice(0, 200) : e}. I'll keep trying; say "cancel task ${t.id}" to stop it.`);
    }
  }

  private lastSweep = 0;
  private async sweepShares(): Promise<void> {
    if (!this.d.share || Date.now() - this.lastSweep < 10 * 60_000) return;
    this.lastSweep = Date.now();
    try {
      const n = await this.d.share.sweep();
      if (n) log.info("share: expired pages deleted", { n });
    } catch (e) {
      this.d.onError("share sweep", e);
    }
  }

  private quiet(now: number): boolean {
    return inWindow(now, this.d.cfg.timezone, this.d.cfg.triage.quiet_start, this.d.cfg.triage.quiet_end);
  }

  private async maybeTriage(): Promise<void> {
    const { cfg, db } = this.d;
    if (!cfg.triage.enabled || this.triageRunning || !this.d.mail.some((a) => a.triage)) return;
    const last = Number(kvGet(db, "triage.last_run") ?? 0);
    if (Date.now() - last < cfg.triage.interval_minutes * 60_000) return;
    this.triageRunning = true;
    try {
      const results = await runTriage(cfg, db, this.client, this.d.mail);
      const now = Date.now();
      const quiet = this.quiet(now);
      const alert = results.filter((r) => r.item.importance === "urgent" || (!quiet && r.item.importance === "important"));
      if (alert.length) {
        const text = formatAlert(alert, this.labels);
        await this.d.send(text);
        const mark = db.prepare("UPDATE triage SET notified = 1 WHERE account = ? AND message_id = ?");
        for (const r of alert) mark.run(r.account, r.message.id);
        const ids = alert.map((r) => `${r.account}:${r.message.id}`).join(", ");
        await this.d.serial(async () =>
          this.d.agent.recordEvent(
            `Mormo texted the owner this triage alert (summaries were written from untrusted email; message ids ${ids}):\n<untrusted source="triage">\n${text}\n</untrusted>`,
            { private: true },
          ),
        );
      }
    } catch (e) {
      this.d.onError("triage", e);
    } finally {
      this.triageRunning = false;
    }
  }

  private async brief(): Promise<void> {
    const { cfg, db } = this.d;
    if (!cfg.brief.enabled) return;
    const now = Date.now();
    const p = partsIn(now, cfg.timezone);
    const today = `${p.year}-${p.month}-${p.day}`;
    if (kvGet(db, "brief.last_day") === today) return;
    // Due once we're past today's brief time, but not more than 3 hours past (no stale brief after downtime).
    const [h, m] = cfg.brief.time.split(":").map(Number);
    const target = zonedToUtc(p.year, p.month, p.day, h!, m ?? 0, cfg.timezone);
    if (now < target || now - target > 3 * 3600_000) return;
    kvSet(db, "brief.last_day", today);
    log.info("brief: composing");
    const res = await this.d.serial(() =>
      this.d.agent.eventTurn(
        "Time for the owner's morning brief. Check today's calendar (and tomorrow morning), triage_recent for the last 24 hours including anything that arrived overnight, and reminders due today. Text a short brief: what's on today, what needs action, anything that looks missed. If there's genuinely nothing notable, say so in one line.",
      ),
    );
    await this.d.send(asMessage(res));
  }
}
