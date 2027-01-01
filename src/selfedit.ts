import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { kvGet, kvSet, type DB } from "./db.js";
import { log } from "./log.js";

// Mormo's side of self-editing (deploy/selfedit has the rest). Mormo never touches code or
// git. It can only:
//   1. queue a change request: the owner approved the exact text first (code_change_request)
//   2. show the builder's result: summary, checks, and the diff on a private page
//   3. record the owner's approval of that exact diff (by sha256) for the root shipper
// and then report what the shipper did. Everything that builds, verifies, deploys or pushes
// runs outside Mormo, as other users.

export const JOBS = "/var/lib/mormo-jobs";

/** Where root sets up other repositories for this pipeline (docs/apps.md): what they are, and their job folders. */
const APPS = { defs: "/etc/mormo-apps", dir: "/var/lib/mormo-apps" };

/** An app: a repository other than Mormo's that the pipeline builds. Its definition is root's; Mormo only reads it. */
export interface App {
  name: string;
  title: string;
  repo: string;
  /** "service" runs on this server; "push" only goes to its repository. */
  ships: "push" | "service";
}

export interface BuildResult {
  id: string;
  status: "building" | "ready" | "failed" | "refused" | "no_change";
  stage?: string;
  base?: string;
  commit?: string;
  files?: string[];
  forbidden?: string[];
  typecheck?: string;
  tests?: string;
  tests_passed?: string;
  evals?: string;
  /** An app's own build step, when it has one. */
  build?: "pass" | "fail";
  summary?: string;
  cost_usd?: number;
  diff_hash?: string;
  finished_at?: number;
  started_at?: number;
  /** While building: when `stage` began and its time limit, after which the builder stops it itself. */
  stage_at?: number;
  stage_limit_s?: number;
  /** The check that hit its time limit instead of finishing. */
  hung?: "tests" | "evals";
  /** The failed checks, run again on main without the change. */
  main_typecheck?: "pass" | "fail";
  main_tests?: "pass" | "fail" | "hung";
}

export interface ShipStatus {
  id: string;
  status: "shipped" | "rolled_back" | "failed" | "refused";
  detail: string;
  at: number;
  /** "shipped", but the push to GitHub failed: it runs, and builds and ships wait until it's there. */
  push?: "failed";
  /** It stopped for a reason that isn't the change's (cut off, GitHub unreachable): the same build can ship again. */
  again?: boolean;
}

/** The ship under way, from the shipper: gone once it has an outcome. */
export interface CurrentShip {
  id: string;
  step: string;
  step_at: number;
  started_at: number;
}

export type LogName = "test" | "test-main" | "typecheck" | "eval" | "build" | "ship-verify" | "claude";

/** Every log a build writes: the newest one shows when it last did anything. */
const BUILD_LOGS = ["npm.log", "claude.jsonl", "typecheck.log", "test.log", "build.log", "eval.log", "typecheck-main.log", "test-main.log"];

/** Files whose changes get flagged loudly in the approval: they hold Mormo's safety properties. */
const SENSITIVE = /^(src\/agent\/(actions|agent|prompt)\.ts|src\/tools\/types\.ts|src\/channels\/|src\/dash\.ts|src\/pages\.ts|src\/main\.ts|src\/config\.ts|src\/relay\/|src\/selfedit|src\/tools\/selfedit|src\/repair\.ts|src\/autoship\.ts|src\/tools\/pipeline\.ts|src\/tools\/safe\.ts|src\/integrations\/(safe|coinbase)\.ts|package\.json|package-lock\.json)/;

/** The same for an app, whose files we don't know: names that usually mean sign-in, money, stored data or packages. */
const APP_SENSITIVE = /(^|\/)(package(-lock)?\.json|CLAUDE\.md)$|auth|login|session|passw|payment|billing|migrat/i;

/** Every path a diff touches, from its own headers (old and new side). */
export function diffFiles(diff: string): string[] {
  const out = new Set<string>();
  for (const m of diff.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) {
    out.add(m[1]!);
    out.add(m[2]!);
  }
  return [...out];
}

/**
 * Read a file the builder wrote, as data: never through a symlink (it could point at Mormo's
 * secrets), only a regular file, only inside the expected results folder.
 */
function readBuilderFile(dir: string, id: string, name: string, max = 2_000_000, tail = false): string | undefined {
  const folder = join(dir, "results", id);
  if (!existsSync(folder) || realpathSync(folder) !== join(realpathSync(join(dir, "results")), id)) return undefined;
  let fd: number;
  try {
    fd = openSync(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return undefined;
    if (st.size > max) {
      if (!tail) return undefined;
      // A log: its end is what matters.
      const buf = Buffer.alloc(max);
      return buf.subarray(0, readSync(fd, buf, 0, max, st.size - max)).toString("utf8");
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** What the model's run has been doing, from its event stream: "Edit src/x.ts", one line a step. */
export function modelSteps(jsonl: string): string {
  const out: string[] = [];
  for (const line of jsonl.split("\n")) {
    let e: { type?: string; message?: { content?: { type?: string; name?: string; text?: string; input?: Record<string, unknown> }[] } };
    try {
      e = JSON.parse(line);
    } catch {
      continue; // cut by the tail, or half written
    }
    if (e?.type !== "assistant" || !Array.isArray(e.message?.content)) continue;
    for (const c of e.message.content) {
      if (c.type === "text" && c.text) out.push(c.text.replace(/\s+/g, " ").slice(0, 200));
      if (c.type === "tool_use") out.push(`${c.name} ${String(c.input?.file_path ?? c.input?.command ?? c.input?.pattern ?? "").replace(/\s+/g, " ")}`.trim().slice(0, 200));
    }
  }
  return out.join("\n");
}

/** With the diff, a package file that only gets Mormo's next version (every self-edit's does) isn't one. */
export function sensitiveFiles(files: string[], diff = "", app = false): string[] {
  const own = releaseOnly(diff);
  return files.filter((f) => (app ? APP_SENSITIVE : SENSITIVE).test(f) && !own.has(f));
}

/** The package files a diff changes only by Mormo's own version number. */
function releaseOnly(diff: string): Set<string> {
  const part = (f: string) => diff.split(/^(?=diff --git )/m).find((p) => p.startsWith(`diff --git a/${f} b/${f}\n`)) ?? "";
  const lines = (f: string) => part(f).split("\n").filter((l) => /^[+-](?!\+\+ |-- )/.test(l));
  const v = /^-  "version": "(\d+\.\d+\.\d+)",\n\+  "version": "(\d+\.\d+\.\d+)",$/.exec(lines("package.json").join("\n"));
  if (!v) return new Set();
  const lock = lines("package-lock.json");
  const same = lock.length === 4 && lock.every((l) => l.replace(/^([+-])\s+/, "$1") === (l[0] === "-" ? `-"version": "${v[1]}",` : `+"version": "${v[2]}",`));
  return new Set(["package.json", ...(same ? ["package-lock.json"] : [])]);
}

export function depChanges(diff: string): string[] {
  // Added lines in package.json's dependency blocks: "name": "version"
  const out: string[] = [];
  const m = /diff --git a\/package\.json b\/package\.json[\s\S]*?(?=\ndiff --git|$)/.exec(diff);
  if (m) {
    out.push(...[...m[0].matchAll(/^\+\s+"([@\w./-]+)":\s*"([^"]+)"/gm)].map((x) => `${x[1]} ${x[2]}`).filter((s) => !s.startsWith("version ")));
    if (/^[+-]\s+"scripts"|^[+-]\s+"(pre|post)?(install|prepare|build|test|start)":/m.test(m[0])) out.push("package.json scripts changed");
  }
  if (/^diff --git a\/package-lock\.json /m.test(diff) && !releaseOnly(diff).has("package-lock.json")) out.push("package-lock.json changed (installed package versions or sources)");
  return [...new Set(out)];
}

export class SelfEdit {
  constructor(
    private db: DB,
    private dir = JOBS,
    /** The model that writes changes; the builder has its own default. */
    private writer: () => string | undefined = () => undefined,
    /** Only beside the real job folder: a test on a server with apps must not find them. */
    private apps: { defs: string; dir: string } | undefined = dir === JOBS ? APPS : undefined,
  ) {}

  /** The apps set up here, by name. Root checks a definition when it's set up, and again at every build. */
  projects(): App[] {
    const { apps } = this;
    if (!apps || !existsSync(apps.defs)) return [];
    return readdirSync(apps.defs).sort().flatMap((f) => {
      const name = /^([a-z][a-z0-9-]{1,15})\.json$/.exec(f)?.[1];
      if (!name || !existsSync(join(apps.dir, name, "queue"))) return [];
      try {
        const d = JSON.parse(readFileSync(join(apps.defs, f), "utf8")) as { title?: unknown; repo?: unknown; ship?: unknown };
        return [{ name, title: String(d.title ?? name), repo: String(d.repo ?? ""), ships: d.ship === "service" ? ("service" as const) : ("push" as const) }];
      } catch {
        return [];
      }
    });
  }

  /** Which app a build is of; undefined for Mormo itself. */
  projectOf(id: string): string | undefined {
    const p = (JSON.parse(kvGet(this.db, `selfedit.job.${id}`) ?? "{}") as { project?: unknown }).project;
    return typeof p === "string" && /^[a-z][a-z0-9-]{1,15}$/.test(p) ? p : undefined;
  }

  /** The app a build is of. One that's since been taken off the server still has its name. */
  appOf(id: string): App | undefined {
    const p = this.projectOf(id);
    return p === undefined ? undefined : (this.projects().find((a) => a.name === p) ?? { name: p, title: p, repo: "", ships: "push" });
  }

  /** What to call a build: "Self-edit #12", or "Orders build #12". */
  label(id: string): string {
    return buildLabel(id, this.appOf(id)?.title);
  }

  /** The job folder of an app, or Mormo's own. They share nothing: a builder sees only its own. */
  folder(project: string | undefined): string {
    return project === undefined ? this.dir : join((this.apps ?? APPS).dir, project);
  }

  private home(id: string): string {
    return this.folder(this.projectOf(id));
  }

  get available(): boolean {
    return existsSync(join(this.dir, "queue"));
  }

  nextId(): number {
    const n = Number(kvGet(this.db, "selfedit.next_id") ?? "1");
    kvSet(this.db, "selfedit.next_id", String(n + 1));
    return n;
  }

  /** Queue a revert of a shipped self-edit: the builder runs git revert on its exact commit. */
  queueRevert(ofId: string): number {
    const r = this.result(ofId);
    const s = this.shipped(ofId);
    if (!r?.commit || s?.status !== "shipped") throw new Error(`self-edit #${ofId} hasn't shipped, so there's nothing to revert`);
    const project = this.projectOf(ofId);
    return this.queue(`Revert ${project ? "build" : "self-edit"} #${ofId}`, `Undo ${project ? "build" : "self-edit"} #${ofId} (${(JSON.parse(kvGet(this.db, `selfedit.job.${ofId}`) ?? "{}") as { title?: string }).title ?? ""}).`, { kind: "revert", target: r.commit, project });
  }

  /** Queue an owner-approved request for the builder. */
  queue(title: string, request: string, extra: { kind?: "revert" | "update" | "major"; target?: string; project?: string } = {}): number {
    if (!this.available) throw new Error("the self-edit pipeline isn't set up on this server");
    if (extra.project !== undefined && !this.projects().some((a) => a.name === extra.project)) throw new Error(`there's no app called "${extra.project}" set up here`);
    const id = this.nextId();
    const file = join(this.folder(extra.project), "queue", `${id}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify({ id: String(id), title, request, queued_at: Date.now(), model: this.writer(), ...extra }));
    // Mormo's umask is 0077; the builder (group mormo-jobs) must be able to read it.
    chmodSync(`${file}.tmp`, 0o640);
    renameSync(`${file}.tmp`, file);
    kvSet(this.db, `selfedit.job.${id}`, JSON.stringify({ title, request, kind: extra.kind, project: extra.project, queued_at: Date.now() }));
    return id;
  }

  result(id: string): BuildResult | undefined {
    const raw = readBuilderFile(this.home(id), id, "result.json", 200_000);
    if (!raw) return undefined;
    try {
      const r = JSON.parse(raw) as BuildResult;
      // The id is ours, not the file's; the file list comes from the diff, not the builder.
      return { ...r, id, files: r.status === "building" ? [] : diffFiles(this.diff(id)) };
    } catch {
      return undefined;
    }
  }

  diff(id: string): string {
    return readBuilderFile(this.home(id), id, "diff.patch", 20_000_000) ?? "";
  }

  log(id: string, name: LogName, max = 6000): string {
    if (name === "ship-verify") {
      // Written by the root shipper into its own folder.
      const f = join(this.home(id), "shipped", `${id}.verify.log`);
      return existsSync(f) ? readFileSync(f, "utf8").slice(-max) : "";
    }
    // The model's result once it's done; until then, what it's doing.
    if (name === "claude") return (readBuilderFile(this.home(id), id, "claude.json") || modelSteps(readBuilderFile(this.home(id), id, "claude.jsonl", 400_000, true) ?? "")).slice(-max);
    return (readBuilderFile(this.home(id), id, `${name}.log`, 2_000_000, true) ?? "").slice(-max);
  }

  /** When a build last wrote to any of its logs. */
  lastOutput(id: string): number | undefined {
    const home = this.home(id);
    const at = BUILD_LOGS.flatMap((f) => {
      const st = lstatSync(join(home, "results", id, f), { throwIfNoEntry: false });
      return st?.isFile() ? [st.mtimeMs] : [];
    });
    return at.length ? Math.max(...at) : undefined;
  }

  /** The ship under way now, if any (the shipper's own note of its step). An app has its own shipper. */
  currentShip(project?: string): CurrentShip | undefined {
    try {
      const c = JSON.parse(readFileSync(join(this.folder(project), "shipped", "current.json"), "utf8")) as CurrentShip;
      return /^\d+$/.test(c.id) ? c : undefined;
    } catch {
      return undefined;
    }
  }

  /** When the owner's approval last went to the shipper, and whether it's still waiting to be taken. */
  approval(id: string): { at: number; waiting: boolean } | undefined {
    const at = Number(kvGet(this.db, `selfedit.approved.${id}`));
    return at ? { at, waiting: existsSync(join(this.home(id), "approved", `${id}.json`)) } : undefined;
  }

  /** Mormo's own queue entries, once built, are cleared (the builder can't remove them). */
  tidyQueue(): void {
    for (const id of this.queued()) if (this.result(id) && this.result(id)!.status !== "building") rmSync(join(this.home(id), "queue", `${id}.json`), { force: true });
  }

  shipped(id: string): ShipStatus | undefined {
    const f = join(this.home(id), "shipped", `${id}.json`);
    if (!existsSync(f)) return undefined;
    try {
      return JSON.parse(readFileSync(f, "utf8")) as ShipStatus;
    } catch {
      return undefined;
    }
  }

  /** The newest 15 of Mormo's own builds, and of each app's, so a busy app can't push the others off. */
  jobs(): { id: string; title: string; status: string; ship?: string; project?: string }[] {
    const ids = (this.db.prepare("SELECT key FROM kv WHERE key LIKE 'selfedit.job.%'").all() as { key: string }[]).map((r) => r.key.slice(13)).sort((a, b) => Number(b) - Number(a));
    const seen = new Map<string | undefined, number>();
    return ids.flatMap((id) => {
      const project = this.projectOf(id);
      const n = (seen.get(project) ?? 0) + 1;
      seen.set(project, n);
      if (n > 15) return [];
      const meta = JSON.parse(kvGet(this.db, `selfedit.job.${id}`) ?? "{}") as { title?: string };
      const r = this.result(id);
      return [{ id, title: meta.title ?? "", status: r?.status ?? (existsSync(join(this.folder(project), "queue", `${id}.json`)) ? "queued" : "unknown"), ship: this.shipped(id)?.status, ...(project ? { project } : {}) }];
    });
  }

  /** Hand the owner's approval of this exact diff to the shipper. */
  approve(id: string, diffHash: string): void {
    const r = this.result(id);
    if (!r || r.status !== "ready") throw new Error(`build #${id} isn't ready to ship`);
    // The diff on disk must still be the one the owner saw.
    const actual = createHash("sha256").update(this.diff(id)).digest("hex");
    if (actual !== diffHash || r.diff_hash !== diffHash) throw new Error(`build #${id}'s diff changed since it was shown; not shipping`);
    const file = join(this.home(id), "approved", `${id}.json`);
    const now = Date.now();
    writeFileSync(`${file}.tmp`, JSON.stringify({ id, diff_hash: diffHash, approved_at: now }));
    // Kept here too: once the shipper takes the file, only root can read it.
    kvSet(this.db, `selfedit.approved.${id}`, String(now));
    renameSync(`${file}.tmp`, file);
  }

  /** Builds that finished and ship outcomes the owner hasn't been told about yet. */
  pending(): { finished: BuildResult[]; shipped: ShipStatus[] } {
    const finished: BuildResult[] = [];
    const shipped: ShipStatus[] = [];
    for (const j of this.jobs()) {
      const r = this.result(j.id);
      if (r && r.status !== "building" && !kvGet(this.db, `selfedit.told_build.${j.id}`)) finished.push(r);
      const s = this.shipped(j.id);
      // Keyed on the outcome's time: a retry after a failed attempt is reported too.
      if (s && kvGet(this.db, `selfedit.told_ship.${j.id}`) !== String(s.at)) shipped.push(s);
    }
    return { finished, shipped };
  }

  markTold(kind: "build" | "ship", id: string): void {
    kvSet(this.db, `selfedit.told_${kind}.${id}`, kind === "ship" ? String(this.shipped(id)?.at ?? Date.now()) : String(Date.now()));
  }

  /** Housekeeping-free listing of queued ids (for status). */
  queued(): string[] {
    return [undefined, ...this.projects().map((a) => a.name)].flatMap((p) => {
      const q = join(this.folder(p), "queue");
      return existsSync(q) ? readdirSync(q).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)) : [];
    });
  }
}

/** "Self-edit #12" for Mormo's own, "Orders build #12" for an app's. */
export const buildLabel = (id: string, app?: string): string => (app === undefined ? `Self-edit #${id}` : `${app} build #${id}`);

/** The approval text for shipping a build: everything comes from the build result and the diff. */
export function shipSummary(r: BuildResult, diff: string, diffLink: string, app?: App): string {
  const files = r.files ?? [];
  const sens = sensitiveFiles(files, diff, !!app);
  const deps = depChanges(diff);
  const added = (diff.match(/^\+(?!\+\+)/gm) ?? []).length;
  const removed = (diff.match(/^-(?!--)/gm) ?? []).length;
  return [
    app ? `Ship build #${r.id} of ${app.title}: ${app.ships === "service" ? "deploy it on this server and push" : "push"} to ${app.repo.replace(/^git@github\.com:|\.git$/g, "")}.` : `Ship self-edit #${r.id}: deploy to Mormo and push to GitHub.`,
    `${files.length} file${files.length === 1 ? "" : "s"}, +${added} −${removed}: ${files.slice(0, 8).join(", ")}${files.length > 8 ? ", …" : ""}`,
    sens.length ? `⚠️ Touches safety-critical code: ${sens.join(", ")}. Read the diff before approving.` : "",
    deps.length ? `⚠️ Adds or changes dependencies: ${deps.join(", ")}.` : "",
    `Checks (builder-reported; the shipper re-runs them): typecheck ${r.typecheck}, tests ${r.tests}${r.tests_passed ? ` (${r.tests_passed})` : ""}${app ? (r.build ? `, build ${r.build}` : "") : `, behaviour suite ${r.evals}`}.`,
    `Diff: ${diffLink}`,
    `Diff sha256 ${r.diff_hash?.slice(0, 12)}…; only this exact diff can ship.${app?.ships === "push" ? "" : ` If ${app?.title ?? "Mormo"} isn't healthy on it, the previous version comes back automatically.`}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function logSelfEdit(msg: string, extra: Record<string, unknown> = {}): void {
  log.info(`selfedit: ${msg}`, extra);
}
