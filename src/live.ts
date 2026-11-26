// What Mormo is doing right now, kept in memory for the ops page: the background loops and
// workers (when each last ran, whether it failed, when it runs next) and the agent's turns and
// tool calls. Names and timings only: no inputs, outputs or message text, so nothing here can
// carry content onto the page. Lost on restart, which is fine for "right now".

export type JobState = "running" | "idle" | "erroring";

export interface JobView {
  name: string;
  label: string;
  state: JobState;
  running: number;
  last_run: number | null;
  next_run: number | null;
  last_error: { at: number; message: string } | null;
}

interface Job {
  label: string;
  running: number;
  lastStart?: number;
  lastEnd?: number;
  lastOk?: number;
  lastError?: { at: number; message: string };
  next?: () => number | null | undefined;
  last?: () => number | null | undefined;
}

export class Jobs {
  private jobs = new Map<string, Job>();

  constructor(private now: () => number = Date.now) {}

  /**
   * Register a loop (again is fine: it keeps the state and takes the new providers). `next` and
   * `last` are read when the page asks, from wherever the loop keeps its schedule.
   */
  define(name: string, label: string, o: { next?: () => number | null | undefined; last?: () => number | null | undefined } = {}): void {
    const j = this.jobs.get(name);
    if (j) Object.assign(j, { label, next: o.next, last: o.last });
    else this.jobs.set(name, { label, running: 0, next: o.next, last: o.last });
  }

  private get(name: string): Job {
    let j = this.jobs.get(name);
    if (!j) this.jobs.set(name, (j = { label: name, running: 0 }));
    return j;
  }

  start(name: string): void {
    const j = this.get(name);
    j.running++;
    j.lastStart = this.now();
  }

  /** The run finished; with an error, the job reads as erroring until a later run succeeds. */
  done(name: string, error?: unknown): void {
    const j = this.get(name);
    j.running = Math.max(0, j.running - 1);
    j.lastEnd = this.now();
    if (error === undefined) j.lastOk = j.lastEnd;
    else j.lastError = { at: j.lastEnd, message: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
  }

  /** Run fn as one run of the job, recording how it ended. Rethrows. */
  async run<T>(name: string, fn: () => Promise<T>): Promise<T> {
    this.start(name);
    try {
      const v = await fn();
      this.done(name);
      return v;
    } catch (e) {
      this.done(name, e);
      throw e;
    }
  }

  list(): JobView[] {
    const safe = (f?: () => number | null | undefined) => {
      try {
        return f?.() ?? null;
      } catch {
        return null;
      }
    };
    return [...this.jobs].map(([name, j]) => {
      const erroring = !!j.lastError && (j.lastOk === undefined || j.lastError.at >= j.lastOk);
      const last = safe(j.last) ?? j.lastStart ?? null;
      return {
        name,
        label: j.label,
        state: j.running > 0 ? "running" : erroring ? "erroring" : "idle",
        running: j.running,
        last_run: last,
        next_run: safe(j.next),
        last_error: j.lastError ?? null,
      };
    });
  }
}

/** The process's job board: the scheduler and main register their loops on it. */
export const jobs = new Jobs();

export interface ToolCallView {
  tool: string;
  ok: boolean;
  ms: number;
  at: number;
}

/** The agent's turns and tool calls in flight, and the last 50 calls. */
export class TurnTracker {
  private seq = 0;
  private turns = new Map<number, { kind: string; started: number }>();
  private calls = new Map<number, { tool: string; started: number }>();
  private recentCalls: ToolCallView[] = [];

  constructor(private now: () => number = Date.now) {}

  turnStart(kind: string): number {
    const id = ++this.seq;
    this.turns.set(id, { kind, started: this.now() });
    return id;
  }

  turnEnd(id: number): void {
    this.turns.delete(id);
  }

  toolStart(tool: string): number {
    const id = ++this.seq;
    this.calls.set(id, { tool, started: this.now() });
    return id;
  }

  toolEnd(id: number, ok: boolean): void {
    const c = this.calls.get(id);
    if (!c) return;
    this.calls.delete(id);
    const at = this.now();
    this.recentCalls.push({ tool: c.tool, ok, ms: at - c.started, at });
    if (this.recentCalls.length > 50) this.recentCalls.splice(0, this.recentCalls.length - 50);
  }

  view(): { turns: { kind: string; started: number }[]; current: { tool: string; started: number }[]; recent: ToolCallView[] } {
    return { turns: [...this.turns.values()], current: [...this.calls.values()], recent: [...this.recentCalls].reverse() };
  }
}
