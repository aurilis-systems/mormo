import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { hostFleetName } from "./host.js";

const git = promisify(execFile);

// The vault: plain markdown files in a folder that Syncthing mirrors to the owner's
// Mac (tailnet only). Mormo and the owner both edit them. The folder is a git repo on
// the host only (.git is excluded from sync), so every change by either side is
// recoverable. Paths from the model are confined to the vault.

export interface VaultConfig {
  path: string;
  /** Where the same folder lives on the owner's Mac, for zed:// / obsidian:// links. */
  mac_path: string;
  obsidian_vault: string;
}

const ALLOWED_EXT = /\.(md|txt|csv|json)$/i;
const MAX_DOC = 2 * 1024 * 1024;

export class Vault {
  constructor(private c: VaultConfig) {}

  get root(): string {
    return this.c.path;
  }

  /** Resolve a vault-relative path, refusing anything that escapes the vault or is hidden. */
  resolve(rel: string): string {
    const clean = rel.replace(/^\/+/, "").trim();
    if (!clean) throw new Error("empty path");
    if (clean.split(/[\\/]/).some((p) => p.startsWith(".") || p === "")) throw new Error("hidden or empty path segments aren't allowed");
    const abs = resolve(this.c.path, clean);
    const r = relative(this.c.path, abs);
    if (r.startsWith("..") || r.startsWith(sep) || resolve(this.c.path, r) !== abs) throw new Error("path escapes the vault");
    // Symlinks (Syncthing syncs them) must not lead out of the vault: check the real path of
    // the nearest existing ancestor, for reads and for writes.
    const root = realpathSync(this.c.path);
    let probe = abs;
    while (!existsSync(probe)) probe = dirname(probe);
    const real = realpathSync(probe);
    if (real !== root && !real.startsWith(root + sep)) throw new Error("path leads outside the vault");
    return abs;
  }

  links(rel: string): { mac: string; obsidian: string } {
    const macFile = join(this.c.mac_path, rel);
    return {
      // Zed opens zed://file/<absolute path> (it registers the scheme on install).
      mac: `zed://file${encodeURI(macFile)}`,
      obsidian: `obsidian://open?vault=${encodeURIComponent(this.c.obsidian_vault)}&file=${encodeURIComponent(rel.replace(/\.md$/i, ""))}`,
    };
  }

  exists(rel: string): boolean {
    return existsSync(this.resolve(rel));
  }

  read(rel: string): string {
    const abs = this.resolve(rel);
    if (!existsSync(abs)) throw new Error(`no doc at ${rel}`);
    if (statSync(abs).size > MAX_DOC) throw new Error("doc is too large to read in full");
    return readFileSync(abs, "utf8");
  }

  /** Write atomically (temp + rename), so Syncthing never ships a half-written file. */
  write(rel: string, content: string): void {
    if (!ALLOWED_EXT.test(rel)) throw new Error("docs must be .md, .txt, .csv or .json");
    if (Buffer.byteLength(content) > MAX_DOC) throw new Error("doc is too large");
    const abs = this.resolve(rel);
    mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
    const tmp = join(dirname(abs), `.${Date.now()}.tmp`);
    writeFileSync(tmp, content, { mode: 0o600 });
    renameSync(tmp, abs);
  }

  list(dir = ""): { path: string; bytes: number; modified: string }[] {
    const out: { path: string; bytes: number; modified: string }[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        if (name.startsWith(".")) continue;
        const abs = join(d, name);
        // lstat, and symlinks skipped: a synced link could point out of the vault (list and
        // search would then read outside it) or loop back on itself.
        const st = lstatSync(abs);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(abs);
        else if (ALLOWED_EXT.test(name)) out.push({ path: relative(this.c.path, abs), bytes: st.size, modified: st.mtime.toISOString() });
      }
    };
    walk(dir ? this.resolve(dir) : this.c.path);
    return out.sort((a, b) => b.modified.localeCompare(a.modified));
  }

  search(query: string, max = 30): { path: string; line: number; text: string }[] {
    const q = query.toLowerCase();
    const hits: { path: string; line: number; text: string }[] = [];
    for (const f of this.list()) {
      if (f.bytes > MAX_DOC) continue;
      const lines = readFileSync(join(this.c.path, f.path), "utf8").split("\n");
      lines.forEach((l, i) => {
        if (hits.length < max && l.toLowerCase().includes(q)) hits.push({ path: f.path, line: i + 1, text: l.trim().slice(0, 200) });
      });
    }
    return hits;
  }

  private lane: Promise<unknown> = Promise.resolve();

  /**
   * Git work runs one piece at a time (parallel tool calls, snapshots and reviews would race).
   * A commit is one piece: add, status and commit together, or two commits interleave and the
   * second finds its changes already committed and fails.
   */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lane.then(fn);
    this.lane = run.catch(() => undefined);
    return run;
  }

  /** One git command. Only inside locked(). */
  private async run(...args: string[]): Promise<string> {
    const { stdout } = await git("git", ["-C", this.c.path, "-c", "user.name=Mormo", "-c", `user.email=mormo@${hostFleetName()}`, ...args], { timeout: 60_000 });
    return stdout;
  }

  private git(...args: string[]): Promise<string> {
    return this.locked(() => this.run(...args));
  }

  /** Commit whatever changed, if anything. */
  async commit(message: string): Promise<boolean> {
    if (!existsSync(join(this.c.path, ".git"))) return false;
    return this.locked(async () => {
      // A git killed by the timeout can leave a stale lock that blocks every later commit.
      const lock = join(this.c.path, ".git", "index.lock");
      if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > 5 * 60_000) rmSync(lock, { force: true });
      await this.run("add", "-A");
      // Only what's staged: a file changed since the add waits for the next commit.
      const staged = await this.run("diff", "--cached", "--name-only");
      if (!staged.trim()) return false;
      await this.run("commit", "-q", "-m", message);
      return true;
    });
  }

  /** What the owner changed in a doc since Mormo last committed it (uncommitted edits). */
  async pendingDiff(rel: string): Promise<string> {
    this.resolve(rel);
    if (!existsSync(join(this.c.path, ".git"))) return "";
    try {
      return (await this.git("diff", "--no-color", "--", rel)).slice(0, 20_000);
    } catch {
      return "";
    }
  }

  async history(rel: string, n = 10): Promise<string> {
    this.resolve(rel);
    return this.git("log", `-${n}`, "--format=%h %ad %s", "--date=format:%Y-%m-%d %H:%M", "--", rel);
  }
}
