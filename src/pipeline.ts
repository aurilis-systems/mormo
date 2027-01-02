import { execFile } from "node:child_process";
import { kvGet, type DB } from "./db.js";
import { buildDeadline, timedOut } from "./changes.js";
import type { Research } from "./research.js";
import type { SelfEdit } from "./selfedit.js";
import { interrupted, type ShipQueue } from "./shipqueue.js";
import { sourceLabel } from "./research-core.js";

// What the builder, the shipper and the research worker are doing right now, for pipeline_status:
// which step, for how long, whether that's slow or stuck, and what waits on what. Read-only, from
// what each of them writes down and from systemd's own state. It says what is known and no more:
// Mormo can't see the builder's processes or the system journal.

export const BUILDER = "mormo-builder.service";
export const SHIPPER = "mormo-shipper.service";
const appUnits = (name: string): [builder: string, shipper: string] => [`mormo-app-builder@${name}.service`, `mormo-app-shipper@${name}.service`];

/** A step that prints as it goes and has said nothing for this long is worth mentioning. */
const QUIET_MS = 10 * 60_000;
/** Steps that only print when they're done: silence means nothing there. */
const SILENT_STEP = /^(typecheck|installing|build)/;

export type UnitStates = Record<string, { active: string; result: string } | undefined>;

/** ActiveState and Result of some units. Empty when systemd can't be asked (not a Linux host, say). */
export function unitStates(units: string[]): Promise<UnitStates> {
  return new Promise((resolve) => {
    execFile("systemctl", ["show", ...units, "-p", "Id", "-p", "ActiveState", "-p", "Result"], { timeout: 10_000 }, (err, stdout) => {
      if (err) return resolve({});
      const out: UnitStates = {};
      for (const block of String(stdout).split(/\n\s*\n/)) {
        const f = Object.fromEntries(block.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
        if (f.Id && f.ActiveState) out[f.Id] = { active: f.ActiveState, result: f.Result ?? "" };
      }
      resolve(out);
    });
  });
}

export interface PipelineStatus {
  /** The whole picture in plain sentences, most pressing first. */
  summary: string[];
  build?: { id: string; step: string; step_for: string; step_limit?: string; running_for: string; last_output?: string };
  waiting: string[];
  ship?: { id: string; step: string; step_for: string };
  units: Record<string, string>;
  research: { summary: string; queued: number };
  /** The end of the running step's log: the builder's words, so untrusted. */
  tail: string[];
}

const ms = (t: number) => (t < 1e12 ? t * 1000 : t);
/** A step's name comes from files the builder can write: a plain alphabet, and short. */
const plain = (s: string) => s.replace(/[^\w ,()-]/g, "").slice(0, 60);
const span = (d: number) => {
  const s = Math.max(0, Math.round(d / 1000));
  return s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
};
const stepLog = (step: string) => (/^tests on main/.test(step) ? "test-main" : /test/.test(step) ? "test" : /typecheck/.test(step) ? "typecheck" : /eval/.test(step) ? "eval" : "claude");

export class Pipeline {
  constructor(
    private d: {
      se: SelfEdit;
      queue: ShipQueue;
      research: Pick<Research, "runner" | "stuck" | "get">;
      db: DB;
      /** A line for each running research job (research-jobs.ts). */
      jobs?: () => string[];
      units?: (names: string[]) => Promise<UnitStates>;
    },
  ) {}

  /** One builder and shipper with what's in their line: Mormo's own, or an app's. */
  private line(now: number, units: UnitStates, app: string | undefined, builder: string, shipper: string, project?: string) {
    const { se, queue, db } = this.d;
    const known = (u: string) => units[u] !== undefined;
    const live = (u: string) => /^(active|activating|reloading|deactivating)$/.test(units[u]?.active ?? "");
    const jobs = se.jobs().filter((j) => j.project === project);
    const name = (id: string) => {
      const t = jobs.find((j) => j.id === id)?.title;
      return `${app === undefined ? "" : `${app} `}#${id}${t ? ` (${t})` : ""}`;
    };
    const summary: string[] = [];
    const waiting: string[] = [];
    let tail: string[] = [];

    // A deployed change that isn't on GitHub holds up everything after it.
    const unpushed = jobs.find((j) => se.shipped(j.id)?.push === "failed");
    if (unpushed) summary.push(`${name(unpushed.id)} is deployed and running but isn't on GitHub: the push failed. It's retried every 15 minutes, and no build or ship starts until it's there.`);

    let ship: PipelineStatus["ship"];
    const shipping = queue.shipping(now, project);
    const current = se.currentShip(project);
    if (current && current.id === shipping) {
      ship = { id: current.id, step: plain(current.step), step_for: span(now - ms(current.step_at)) };
      summary.push(`${name(current.id)} is shipping: ${ship.step} for ${ship.step_for}.${known(shipper) && !live(shipper) ? " But the shipper isn't running, so it was cut off: the next builder run (every 15 minutes) reports it, and puts the old version back if it was mid-deploy." : ""}`);
    } else if (shipping && !queue.waiting(project).includes(shipping)) summary.push(`${name(shipping)} was approved and the shipper took it, but it hasn't said which step it's on.`);
    for (const id of queue.waiting(project)) {
      waiting.push(`${name(id)} is approved and waits ${ship && ship.id !== id ? `for #${ship.id} to ship` : "for the shipper to start, which takes seconds"}`);
      if (!ship && known(shipper) && !live(shipper)) summary.push(`${name(id)} is approved, but the shipper isn't running (${units[shipper]!.active}, last result ${units[shipper]!.result}). If that lasts more than a minute, ${app === undefined ? "pipeline_repair start_ship starts it, and pipeline_log shipper says why it stopped" : `someone has to look on the server: journalctl -u ${shipper}`}.`);
    }

    let build: PipelineStatus["build"];
    const building = jobs.filter((j) => j.status === "building").map((j) => j.id);
    for (const id of building) {
      const r = se.result(id);
      if (!r) continue;
      const started = r.started_at ? ms(r.started_at) : Number(kvGet(db, `selfedit.started.${id}`)) || now;
      const step = plain(r.stage ?? "starting");
      const stepAt = r.stage_at ? ms(r.stage_at) : started;
      const out = se.lastOutput(id);
      if (known(builder) && !live(builder)) {
        summary.push(`${name(id)} still says it's building (${step}), but the builder isn't running, so it's dead. The next builder run, within 15 minutes, marks it failed and I'll offer a retry.`);
        continue;
      }
      if (timedOut(db, id) || interrupted(db, id)) {
        summary.push(`${name(id)} was given up on while ${step}; the builder hasn't closed it yet.`);
        continue;
      }
      build = { id, step, step_for: span(now - stepAt), step_limit: r.stage_limit_s ? span(r.stage_limit_s * 1000) : undefined, running_for: span(now - started), last_output: out ? `${span(now - out)} ago` : undefined };
      const quiet = out && !SILENT_STEP.test(step) ? now - Math.max(out, stepAt) : 0;
      summary.push(
        `${name(id)} is building: ${step} for ${build.step_for}${build.step_limit ? ` (stopped at ${build.step_limit})` : ""}, ${build.running_for} in all. ` +
          (quiet > QUIET_MS ? `It has printed nothing for ${span(quiet)}, so it may be stuck; ` : "Nothing looks wrong; ") +
          `if it hangs, it's marked failed by itself in ${span(Math.max(0, buildDeadline(r, started) - now))} at most.`,
      );
      tail = se.log(id, stepLog(step)).split("\n").filter((l) => l.trim()).slice(-12).map((l) => l.slice(0, 300));
    }

    const queued = se.queued().filter((id) => se.projectOf(id) === project && !se.result(id)).sort((a, b) => Number(a) - Number(b));
    for (const id of queued) {
      const first = queued[0] === id;
      const why = unpushed ? `for #${unpushed.id} to reach GitHub` : ship ? `for #${ship.id} to ship` : build ? `for build #${build.id}${first ? "" : ` and #${queued[0]}`}` : !first ? `for #${queued[0]}` : live(builder) ? "for the builder, which is starting" : "for the builder, which isn't running; it looks at the queue every 15 minutes";
      waiting.push(`${name(id)} is queued and waits ${why}`);
    }
    for (const id of queue.held().filter((x) => se.projectOf(x) === project)) {
      const t = queue.heldText(id, now);
      if (t) waiting.push(`${name(id)} is ${t}`);
    }
    if (units[builder]?.active === "failed") summary.push(`${app === undefined ? "The" : `${app}'s`} builder's last run failed (${units[builder]!.result})${unpushed ? ", because of that push" : (app === undefined ? ". pipeline_log builder says why" : `. Why is on the server: journalctl -u ${builder}`)}.`);

    return { summary, waiting, build, ship, tail };
  }

  async status(now: number): Promise<PipelineStatus> {
    const { se, db } = this.d;
    // Each app has a builder and a shipper of its own, and they run beside Mormo's (docs/apps.md).
    const apps = se.projects();
    const units = await (this.d.units ?? unitStates)([BUILDER, SHIPPER, ...apps.flatMap((a) => appUnits(a.name))]);
    const own = this.line(now, units, undefined, BUILDER, SHIPPER);
    const lines = [own, ...apps.map((a) => this.line(now, units, a.title, ...appUnits(a.name), a.name))];
    const summary = lines.flatMap((l) => l.summary);
    const waiting = lines.flatMap((l) => l.waiting);
    // The one whose step and log are shown: Mormo's own if there is one.
    const building = lines.find((l) => l.build);
    const ship = lines.find((l) => l.ship)?.ship;
    summary.push(...(this.d.jobs?.() ?? []));
    const runner = this.d.research.runner();
    if (runner.set_up) {
      const o = runner.oldest_queued;
      const stuck = o && this.d.research.stuck(o.id, o.created_at, runner);
      if (runner.current) {
        let what = "";
        try {
          const { job } = this.d.research.get(runner.current);
          what = ` (${plain(sourceLabel(job.source))}, up to ${span(job.limits.time_s * 1000)} plus the download)`;
        } catch {
          // Its job file is gone or unreadable: the id alone will do.
        }
        summary.push(`Research trial ${runner.current}${what} is running${runner.queued ? `, with ${runner.queued} waiting` : ""}.`);
      }
      if (stuck) summary.push(stuck);
      else if (!runner.runs_jobs) summary.push(`Research: ${runner.summary}.`);
    }
    if (!summary.length) summary.push(waiting.length ? "Nothing is building or shipping right now." : "Nothing is building, shipping or waiting.");

    return {
      summary,
      ...(building?.build ? { build: building.build } : {}),
      ...(ship ? { ship } : {}),
      waiting,
      units: Object.fromEntries([BUILDER, SHIPPER, ...apps.flatMap((a) => appUnits(a.name))].map((u) => [u, units[u] ? `${units[u]!.active} (last result ${units[u]!.result})` : "unknown: systemd can't be asked"])),
      research: { summary: runner.summary, queued: runner.queued },
      tail: building?.tail ?? [],
    };
  }
}
