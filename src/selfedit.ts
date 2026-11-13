import { chmodSync, closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
  summary?: string;
  cost_usd?: number;
  diff_hash?: string;
  finished_at?: number;
  started_at?: number;
}

export interface ShipStatus {
  id: string;
  status: "shipped" | "rolled_back" | "failed" | "refused";
  detail: string;
  at: number;
}

/** Files whose changes get flagged loudly in the approval: they hold Mormo's safety properties. */
const SENSITIVE = /^(src\/agent\/(actions|agent|prompt)\.ts|src\/tools\/types\.ts|src\/channels\/|src\/dash\.ts|src\/pages\.ts|src\/main\.ts|src\/config\.ts|src\/relay\/|src\/selfedit|src\/tools\/selfedit|src\/tools\/safe\.ts|src\/integrations\/(safe|coinbase)\.ts|package\.json|package-lock\.json)/;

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
function readBuilderFile(dir: string, id: string, name: string, max = 2_000_000): string | undefined {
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
    if (!st.isFile() || st.size > max) return undefined;
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export function sensitiveFiles(files: string[]): string[] {
  return files.filter((f) => SENSITIVE.test(f));
}

export function depChanges(diff: string): string[] {
  // Added lines in package.json's dependency blocks: "name": "version"
  const out: string[] = [];
  const m = /diff --git a\/package\.json b\/package\.json[\s\S]*?(?=\ndiff --git|$)/.exec(diff);
  if (m) {
    out.push(...[...m[0].matchAll(/^\+\s+"([@\w./-]+)":\s*"([^"]+)"/gm)].map((x) => `${x[1]} ${x[2]}`).filter((s) => !s.startsWith("version ")));
    if (/^[+-]\s+"scripts"|^[+-]\s+"(pre|post)?(install|prepare|build|test|start)":/m.test(m[0])) out.push("package.json scripts changed");
  }
  if (/^diff --git a\/package-lock\.json /m.test(diff)) out.push("package-lock.json changed (installed package versions or sources)");
  return [...new Set(out)];
}

export class SelfEdit {
  constructor(
    private db: DB,
    private dir = JOBS,
  ) {}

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
    return this.queue(`Revert self-edit #${ofId}`, `Undo self-edit #${ofId} (${(JSON.parse(kvGet(this.db, `selfedit.job.${ofId}`) ?? "{}") as { title?: string }).title ?? ""}).`, { kind: "revert", target: r.commit });
  }

  /** Queue an owner-approved request for the builder. */
  queue(title: string, request: string, extra: { kind?: "revert"; target?: string } = {}): number {
    if (!this.available) throw new Error("the self-edit pipeline isn't set up on this server");
    const id = this.nextId();
    const file = join(this.dir, "queue", `${id}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify({ id: String(id), title, request, queued_at: Date.now(), ...extra }));
    // Mormo's umask is 0077; the builder (group mormo-jobs) must be able to read it.
    chmodSync(`${file}.tmp`, 0o640);
    renameSync(`${file}.tmp`, file);
    kvSet(this.db, `selfedit.job.${id}`, JSON.stringify({ title, request, queued_at: Date.now() }));
    return id;
  }

  result(id: string): BuildResult | undefined {
    const raw = readBuilderFile(this.dir, id, "result.json", 200_000);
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
    return readBuilderFile(this.dir, id, "diff.patch", 20_000_000) ?? "";
  }

  log(id: string, name: "test" | "typecheck" | "eval" | "ship-verify" | "claude"): string {
    if (name === "ship-verify") {
      // Written by the root shipper into its own folder.
      const f = join(this.dir, "shipped", `${id}.verify.log`);
      return existsSync(f) ? readFileSync(f, "utf8").slice(-6000) : "";
    }
    return (readBuilderFile(this.dir, id, name === "claude" ? "claude.json" : `${name}.log`) ?? "").slice(-6000);
  }

  /** Mormo's own queue entries, once built, are cleared (the builder can't remove them). */
  tidyQueue(): void {
    for (const id of this.queued()) if (this.result(id) && this.result(id)!.status !== "building") rmSync(join(this.dir, "queue", `${id}.json`), { force: true });
  }

  shipped(id: string): ShipStatus | undefined {
    const f = join(this.dir, "shipped", `${id}.json`);
    if (!existsSync(f)) return undefined;
    try {
      return JSON.parse(readFileSync(f, "utf8")) as ShipStatus;
    } catch {
      return undefined;
    }
  }

  jobs(): { id: string; title: string; status: string; ship?: string }[] {
    const ids = (this.db.prepare("SELECT key FROM kv WHERE key LIKE 'selfedit.job.%'").all() as { key: string }[]).map((r) => r.key.slice(13)).sort((a, b) => Number(b) - Number(a));
    return ids.slice(0, 15).map((id) => {
      const meta = JSON.parse(kvGet(this.db, `selfedit.job.${id}`) ?? "{}") as { title?: string };
      const r = this.result(id);
      return { id, title: meta.title ?? "", status: r?.status ?? (existsSync(join(this.dir, "queue", `${id}.json`)) ? "queued" : "unknown"), ship: this.shipped(id)?.status };
    });
  }

  /** Hand the owner's approval of this exact diff to the shipper. */
  approve(id: string, diffHash: string): void {
    const r = this.result(id);
    if (!r || r.status !== "ready") throw new Error(`build #${id} isn't ready to ship`);
    // The diff on disk must still be the one the owner saw.
    const actual = createHash("sha256").update(this.diff(id)).digest("hex");
    if (actual !== diffHash || r.diff_hash !== diffHash) throw new Error(`build #${id}'s diff changed since it was shown; not shipping`);
    const file = join(this.dir, "approved", `${id}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify({ id, diff_hash: diffHash, approved_at: Date.now() }));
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
    const q = join(this.dir, "queue");
    return existsSync(q) ? readdirSync(q).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)) : [];
  }
}

/** The approval text for shipping a build: everything comes from the build result and the diff. */
export function shipSummary(r: BuildResult, diff: string, diffLink: string): string {
  const files = r.files ?? [];
  const sens = sensitiveFiles(files);
  const deps = depChanges(diff);
  const added = (diff.match(/^\+(?!\+\+)/gm) ?? []).length;
  const removed = (diff.match(/^-(?!--)/gm) ?? []).length;
  return [
    `Ship self-edit #${r.id}: deploy to Mormo and push to GitHub.`,
    `${files.length} file${files.length === 1 ? "" : "s"}, +${added} −${removed}: ${files.slice(0, 8).join(", ")}${files.length > 8 ? ", …" : ""}`,
    sens.length ? `⚠️ Touches safety-critical code: ${sens.join(", ")}. Read the diff before approving.` : "",
    deps.length ? `⚠️ Adds or changes dependencies: ${deps.join(", ")}.` : "",
    `Checks (builder-reported; the shipper re-runs them): typecheck ${r.typecheck}, tests ${r.tests}${r.tests_passed ? ` (${r.tests_passed})` : ""}, behaviour suite ${r.evals}.`,
    `Diff: ${diffLink}`,
    `Diff sha256 ${r.diff_hash?.slice(0, 12)}…; only this exact diff can ship. If Mormo isn't healthy on it, the previous version comes back automatically.`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function logSelfEdit(msg: string, extra: Record<string, unknown> = {}): void {
  log.info(`selfedit: ${msg}`, extra);
}
