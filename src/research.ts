import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HEARTBEAT_MAX_AGE_MS, JobSchema, KEEP_DAYS, ReportSchema, SPOOL, WorkerStateSchema, type Job, type Limits, type NetworkMode, type Report, type Source } from "./research-core.js";

// Research trials, Mormo's side (docs/research-runner.md). Mormo only writes job files and
// reads reports; the worker (research-worker.ts, its own user and unit) downloads and runs
// everything. Nothing here ever executes downloaded code, and no path here points into the
// worker's sandbox.
//
// The worker's files are read as data: a report is parsed against its schema and anything
// that doesn't fit is an error, not a result. Until the owner has done the host setup (the
// worker's heartbeat is there, fresh, and all its checks pass), every call fails with
// "host setup not done" instead of queueing work nothing will run.

const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

export const SETUP_NOT_DONE = "research runner host setup not done (see docs/research-runner.md)";

export type JobView =
  | { state: "queued"; job: Job }
  | { state: "running"; job: Job }
  | { state: "done"; job: Job; report: Report; artifactDir: string }
  | { state: "lost"; job: Job; reason: string };

export class Research {
  constructor(
    readonly spool: string,
    private now: () => number = () => Date.now(),
  ) {}

  /** Why trials can't run yet, or null when the worker is up and its setup checks pass. */
  setupProblem(): string | null {
    const f = join(this.spool, SPOOL.state, "worker.json");
    if (!existsSync(join(this.spool, SPOOL.jobs)) || !existsSync(f)) return SETUP_NOT_DONE;
    let s;
    try {
      s = WorkerStateSchema.parse(JSON.parse(readFileSync(f, "utf8")));
    } catch {
      return `${SETUP_NOT_DONE}: the worker's state file is unreadable`;
    }
    if (this.now() - s.at > HEARTBEAT_MAX_AGE_MS) return `${SETUP_NOT_DONE}: the worker isn't running (last seen ${Math.round((this.now() - s.at) / 60_000)} min ago)`;
    const failed = Object.entries(s.checks).filter(([, c]) => !c.ok);
    if (failed.length) return `${SETUP_NOT_DONE}: ${failed.map(([k, c]) => `${k}: ${c.detail}`).join("; ")}`.slice(0, 1000);
    return null;
  }

  private current(): string | null {
    try {
      return WorkerStateSchema.parse(JSON.parse(readFileSync(join(this.spool, SPOOL.state, "worker.json"), "utf8"))).current;
    } catch {
      return null;
    }
  }

  /** Queue a trial. Throws the setup message if the host isn't ready. */
  enqueue(source: Source, commands: string[], network: NetworkMode, limits: Limits): Job {
    const problem = this.setupProblem();
    if (problem) throw new Error(problem);
    this.sweep();
    const job = JobSchema.parse({ id: Array.from(randomBytes(12), (b) => ID_CHARS[b % 36]).join(""), source, commands, network, limits, created_at: this.now() });
    const dir = join(this.spool, SPOOL.jobs);
    const tmp = join(dir, `.${job.id}.tmp`);
    writeFileSync(tmp, JSON.stringify(job), { mode: 0o640 });
    renameSync(tmp, join(dir, `${job.id}.json`));
    return job;
  }

  /** A job and, once the worker has written it, its report. */
  get(id: string): JobView {
    if (!/^[a-z0-9]{12}$/.test(id)) throw new Error("not a research job id");
    const f = join(this.spool, SPOOL.jobs, `${id}.json`);
    if (!existsSync(f)) throw new Error(`no research job ${id} (reports are kept ${KEEP_DAYS} days)`);
    const job = JobSchema.parse(JSON.parse(readFileSync(f, "utf8")));
    const dir = join(this.spool, SPOOL.results, id);
    const rf = join(dir, "report.json");
    if (!existsSync(rf)) return { state: this.current() === id ? "running" : "queued", job };
    try {
      const report = ReportSchema.parse(JSON.parse(readFileSync(rf, "utf8")));
      if (report.id !== id) throw new Error("report is for another job");
      return { state: "done", job, report, artifactDir: join(dir, "artifacts") };
    } catch (e) {
      return { state: "lost", job, reason: `the worker's report doesn't parse: ${String((e as Error).message ?? e).slice(0, 300)}` };
    }
  }

  /** Mormo's job files older than KEEP_DAYS go (on each enqueue); the worker sweeps its own results. */
  sweep(): number {
    const dir = join(this.spool, SPOOL.jobs);
    let n = 0;
    for (const f of existsSync(dir) ? readdirSync(dir) : []) {
      const p = join(dir, f);
      if (this.now() - statSync(p).mtimeMs > KEEP_DAYS * 86400_000) {
        rmSync(p, { force: true });
        n++;
      }
    }
    return n;
  }
}

/** For tests and the docs' verify step: lay out an empty spool. The real one is made by the setup script, as root. */
export function makeSpool(root: string): void {
  for (const d of Object.values(SPOOL)) mkdirSync(join(root, d), { recursive: true });
}
