import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fchmodSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Alerts } from "./alerts/alerts.js";
import {
  HEARTBEAT_ALIVE_MS,
  HEARTBEAT_MAX_AGE_MS,
  JobSchema,
  KEEP_DAYS,
  QUEUED_ALERT_MS,
  QUEUED_STUCK_MS,
  ReportSchema,
  RESEARCH_SETUP,
  RESEARCH_UNIT,
  SPOOL,
  WorkerStateSchema,
  type Job,
  type Limits,
  type NetworkMode,
  type Report,
  type Source,
  type WorkerState,
} from "./research-core.js";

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

/**
 * Whether anything is working through the queue, from the worker's heartbeat file and the job
 * files. heartbeat "alive" means a beat within HEARTBEAT_ALIVE_MS, "stale" an older one, "missing"
 * no readable heartbeat at all. set_up is false until the spool exists (the setup script makes it).
 */
export interface RunnerStatus {
  set_up: boolean;
  heartbeat: "alive" | "stale" | "missing";
  heartbeat_age_s: number | null;
  /** Alive with all setup checks passing, so queued jobs will start. */
  runs_jobs: boolean;
  current: string | null;
  version: string | null;
  failed_checks: string[];
  /** Jobs with no report that aren't the one running. */
  queued: number;
  oldest_queued: { id: string; created_at: number; age_s: number } | null;
  summary: string;
}

/** What to do about a worker that isn't running, with the unit and commands the setup script installs. */
export const RUNNER_FIX =
  `Likely fix: check the research worker unit (sudo systemctl status ${RESEARCH_UNIT}), read its log (sudo journalctl -u ${RESEARCH_UNIT} -n 100), ` +
  `and if the unit is missing or broken rerun ${RESEARCH_SETUP} (sudo bash ${RESEARCH_SETUP} apply, then sudo systemctl enable --now mormo-research-nft mormo-research, then sudo bash ${RESEARCH_SETUP} verify).`;

const mins = (ms: number) => Math.max(1, Math.floor(ms / 60_000));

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
    return this.worker()?.current ?? null;
  }

  private worker(): WorkerState | null {
    try {
      return WorkerStateSchema.parse(JSON.parse(readFileSync(join(this.spool, SPOOL.state, "worker.json"), "utf8")));
    } catch {
      return null;
    }
  }

  /** Is a worker running and taking jobs, and how deep is the queue. Never throws: it's what explains failures. */
  runner(): RunnerStatus {
    const now = this.now();
    const set_up = existsSync(join(this.spool, SPOOL.jobs));
    const s = this.worker();
    const age = s ? Math.max(0, now - s.at) : null;
    // A worker without a version predates the 15 s heartbeat and beats once a minute.
    const aliveMs = s?.version ? HEARTBEAT_ALIVE_MS : HEARTBEAT_MAX_AGE_MS;
    const heartbeat = age === null ? "missing" : age <= aliveMs ? "alive" : "stale";
    const failed_checks = s ? Object.entries(s.checks).filter(([, c]) => !c.ok).map(([k, c]) => `${k}: ${c.detail}`) : [];
    const current = heartbeat === "alive" ? (s?.current ?? null) : null;
    const pending: { id: string; at: number }[] = [];
    const dir = join(this.spool, SPOOL.jobs);
    let files: string[] = [];
    try {
      files = set_up ? readdirSync(dir) : [];
    } catch {}
    for (const f of files) {
      const m = /^([a-z0-9]{12})\.json$/.exec(f);
      if (!m || m[1] === current || existsSync(join(this.spool, SPOOL.results, m[1]!, "report.json"))) continue;
      try {
        pending.push({ id: m[1]!, at: JobSchema.parse(JSON.parse(readFileSync(join(dir, f), "utf8"))).created_at });
      } catch {
        /* not a job: the worker skips it too */
      }
    }
    const oldest = pending.sort((a, b) => a.at - b.at)[0];
    let summary: string;
    if (!set_up) summary = SETUP_NOT_DONE;
    else if (heartbeat === "missing")
      summary = existsSync(join(this.spool, SPOOL.state, "worker.json")) ? "heartbeat file unreadable: worker state unknown" : "no heartbeat at all: worker not running";
    else if (heartbeat === "stale") summary = `no heartbeat for ${mins(age!)} min: worker not running`;
    else {
      summary = `worker alive, last heartbeat ${Math.round(age! / 1000)}s ago, ${current ? `running job ${current}` : "idle"}`;
      if (failed_checks.length) summary += `, but its setup checks fail so it runs nothing (${failed_checks.join("; ")})`;
      if (!s!.version) summary += `; it's an older worker build, restart ${RESEARCH_UNIT} to pick up the deployed code`;
    }
    return {
      set_up,
      heartbeat,
      heartbeat_age_s: age === null ? null : Math.round(age / 1000),
      runs_jobs: heartbeat === "alive" && !failed_checks.length,
      current,
      version: s?.version ?? null,
      failed_checks,
      queued: pending.length,
      oldest_queued: oldest ? { id: oldest.id, created_at: oldest.at, age_s: Math.round(Math.max(0, now - oldest.at) / 1000) } : null,
      summary: summary.slice(0, 1000),
    };
  }

  /**
   * Why a job queued since `createdAt` hasn't started, said plainly with the fix, or null while
   * there's no reason to worry (it's young, or a live worker is busy with an earlier job).
   */
  stuck(id: string, createdAt: number, r: RunnerStatus = this.runner()): string | null {
    const age = this.now() - createdAt;
    if (age <= QUEUED_STUCK_MS || !r.set_up) return null;
    const head = `Job ${id} has been queued ${mins(age)} min`;
    // Seen from here whatever the worker's state, so it's said in every case below.
    const perm = this.jobFileProblem(id);
    const permFix = `queue the trial again (current Mormo writes job files 0640 whatever its umask), or sudo chmod 0640 the file`;
    const permNote = perm ? ` Also, ${perm}: ${permFix}.` : "";
    if (r.heartbeat !== "alive") return `${head} and no research worker is running (${r.summary}), so it won't start. ${RUNNER_FIX}${permNote}`;
    if (r.failed_checks.length)
      return `${head}: the worker is alive but its setup checks fail, so it runs nothing (${r.failed_checks.join("; ")}). Fix what failed, then sudo systemctl restart ${RESEARCH_UNIT} (it checks only at start); sudo bash ${RESEARCH_SETUP} verify shows what's wrong.${permNote}`.slice(0, 1500);
    // A ready worker looks for jobs every few seconds, so an idle one that hasn't taken this job
    // can't read it: file permissions, or a worker older than the job format.
    if (!r.current) {
      if (perm)
        return `${head} and the worker is alive and idle but hasn't picked it up: ${perm}. Fix: ${permFix}; sudo bash ${RESEARCH_SETUP} verify checks the worker can read a fresh job file.`;
      return `${head} and the worker is alive and idle but hasn't picked it up: it probably can't read the job file (file permissions). Restart it (sudo systemctl restart ${RESEARCH_UNIT}) in case it runs older code, then check sudo journalctl -u ${RESEARCH_UNIT} -n 100 and sudo bash ${RESEARCH_SETUP} verify.`;
    }
    return null;
  }

  /**
   * One notify alert when a job has waited over QUEUED_ALERT_MS with no heartbeat. It's closed
   * (silently) once the worker beats again or nothing waits, so a later outage alerts afresh;
   * Alerts.raise dedupes by key, so calling this every scheduler tick sends nothing new.
   */
  async watch(alerts: Alerts): Promise<void> {
    const key = "research:stuck";
    const r = this.runner();
    const o = r.oldest_queued;
    if (!r.set_up || r.heartbeat === "alive" || !o || this.now() - o.created_at <= QUEUED_ALERT_MS) {
      alerts.resolve(key);
      return;
    }
    await alerts.raise({
      source: "research",
      key,
      severity: "notify",
      title: "Research worker isn't running; a trial is stuck in the queue",
      detail: `${r.queued} trial${r.queued === 1 ? "" : "s"} waiting. ${this.stuck(o.id, o.created_at, r) ?? r.summary}`,
    });
  }

  /** Queue a trial. Throws the setup message if the host isn't ready. */
  enqueue(source: Source, commands: string[], network: NetworkMode, limits: Limits, lane?: Job["lane"]): Job {
    const problem = this.setupProblem();
    if (problem) throw new Error(problem);
    this.sweep();
    const job = JobSchema.parse({ id: Array.from(randomBytes(12), (b) => ID_CHARS[b % 36]).join(""), source, commands, network, limits, lane, created_at: this.now() });
    writeJobFile(join(this.spool, SPOOL.jobs), `${job.id}.json`, JSON.stringify(job));
    return job;
  }

  /**
   * Why the worker can't read a job file, when that shows from here: it must be group-readable
   * and in the spool group (the jobs dir's group, which setgid hands down). Null when it looks fine.
   */
  private jobFileProblem(id: string): string | null {
    try {
      const dir = join(this.spool, SPOOL.jobs);
      const st = statSync(join(dir, `${id}.json`));
      if (!(st.mode & 0o040)) return `its job file is mode ${(st.mode & 0o777).toString(8).padStart(4, "0")}, not group-readable, so the worker can't read it`;
      if (st.gid !== statSync(dir).gid) return `its job file's group (gid ${st.gid}) isn't the jobs directory's (gid ${statSync(dir).gid}), so the worker can't read it`;
    } catch {}
    return null;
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

/** A job file's mode: Mormo reads and writes, the worker reads through the spool group, nobody else. */
export const JOB_FILE_MODE = 0o640;

/**
 * Write a job file atomically with mode JOB_FILE_MODE whatever the process umask (Mormo's unit may
 * set 0077, which would leave it 0600 and unreadable to the worker). The temp name starts with a
 * dot, so the worker never takes a half-written file for a job; rename makes it appear whole.
 */
export function writeJobFile(dir: string, name: string, data: string): void {
  const tmp = join(dir, `.${name}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    const fd = openSync(tmp, "wx", JOB_FILE_MODE);
    try {
      writeFileSync(fd, data);
      // The open mode was masked by the umask; this isn't.
      fchmodSync(fd, JOB_FILE_MODE);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, join(dir, name));
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
