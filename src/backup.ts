import { spawn, execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { promisify } from "node:util";
import { JWT } from "google-auth-library";
import { type Config, readSecret } from "./config.js";
import { kvGet, kvSet, type DB } from "./db.js";

const run = promisify(execFile);

// Nightly encrypted backup of everything needed to bring Mormo back on a new host:
// a consistent snapshot of the database, the vault's git history (as a bundle),
// config, secrets, the env file and signal-cli's account data.
//
// It's encrypted with age to a public key whose private half lives only on the
// owner's Mac: the host can write backups but can never read them. The bucket's
// service account can only create objects (no read, overwrite or delete), so even
// a compromised Mormo can't destroy its history; a lifecycle rule expires backups
// after 90 days.

export interface BackupConfig {
  bucket: string;
  key_file: string;
  /** age public key (age1…). */
  recipient: string;
  time: string;
}

export interface BackupResult {
  object: string;
  bytes: number;
  at: number;
}

function pipeline(tarArgs: string[], recipient: string, cwd: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const tar = spawn("tar", tarArgs, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const age = spawn("age", ["-r", recipient], { stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let err = "";
    let failed = false;
    const fail = (e: unknown) => {
      if (failed) return;
      failed = true;
      tar.kill();
      age.kill();
      reject(e instanceof Error ? e : new Error(String(e)));
    };
    tar.on("error", fail);
    age.on("error", fail);
    age.stdin.on("error", fail); // EPIPE if age dies early
    tar.stdout.pipe(age.stdin);
    tar.stderr.on("data", (d) => (err += d));
    age.stderr.on("data", (d) => (err += d));
    age.stdout.on("data", (d: Buffer) => chunks.push(d));
    // Wait for both processes, in whichever order they finish.
    const done = (p: ReturnType<typeof spawn>) => new Promise<number | null>((r) => p.on("close", (c) => r(c)));
    Promise.all([done(tar), done(age)]).then(([tc, ac]) => {
      if (failed) return;
      if (ac === 0 && tc === 0) resolve(Buffer.concat(chunks));
      else fail(new Error(`backup pipeline failed (tar ${tc}, age ${ac}): ${err.slice(0, 300)}`));
    });
  });
}

/** Consistent copies of signal-cli's SQLite databases (it's running, so copying the files raw could tear). */
function snapshotSignal(cfg: Config, work: string): void {
  const base = join(cfg.signal?.data_dir ?? join(cfg.home, "signal"), "data");
  if (!existsSync(base)) return;
  for (const d of readdirSync(base)) {
    const db = join(base, d, "account.db");
    if (!existsSync(db)) continue;
    mkdirSync(join(work, "signal-db", d), { recursive: true });
    const src = new DatabaseSync(db, { readOnly: true });
    try {
      src.exec(`VACUUM INTO '${join(work, "signal-db", d, "account.db").replaceAll("'", "''")}'`);
    } finally {
      src.close();
    }
  }
}

export async function runBackup(cfg: Config, db: DB, b: BackupConfig): Promise<BackupResult> {
  if (!/^age1[0-9a-z]{58}$/.test(b.recipient)) throw new Error("backup.recipient isn't an age public key");
  const work = mkdtempSync(join(cfg.home, ".backup-"));
  try {
    // Consistent snapshot even while Mormo is writing (WAL mode).
    db.exec(`VACUUM INTO '${join(work, "mormo.db").replaceAll("'", "''")}'`);
    const vault = cfg.vault.path;
    if (existsSync(join(vault, ".git"))) await run("git", ["-C", vault, "bundle", "create", join(work, "vault.bundle"), "--all"], { timeout: 120_000 });
    if (existsSync("/etc/mormo/env")) await run("cp", ["/etc/mormo/env", join(work, "etc-mormo-env")]);
    snapshotSignal(cfg, work);
    const proof = randomBytes(32).toString("hex");
    writeFileSync(join(work, "restore-proof"), proof);
    const items = ["restore-proof", "mormo.db", "vault.bundle", "etc-mormo-env", "signal-db"].filter((p) => existsSync(join(work, p)));
    const home = ["config.toml", "secrets", "signal", "syncthing", "pages", "files", ".local/share/fonts"].filter((p) => existsSync(join(cfg.home, p)));
    // signal's live account.db* is replaced by the consistent copy in signal-db/.
    const tarArgs = [
      "-czf", "-", "--warning=no-file-changed",
      "--exclude=signal/attachments", "--exclude=signal/data/*/account.db", "--exclude=signal/data/*/account.db-*", "--exclude=syncthing/index-*",
      "-C", work, ...items, "-C", cfg.home, ...home,
    ];
    const encrypted = await pipeline(tarArgs, b.recipient, cfg.home);

    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    const object = `mormo/${stamp.slice(0, 4)}/${stamp.slice(5, 7)}/mormo-${stamp}.tar.gz.age`;
    const key = JSON.parse(readSecret(cfg, b.key_file));
    const client = new JWT({ email: key.client_email, key: key.private_key, scopes: ["https://www.googleapis.com/auth/devstorage.read_write"] });
    await client.request({
      url: `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(b.bucket)}/o?uploadType=media&ifGenerationMatch=0&name=${encodeURIComponent(object)}`,
      method: "POST",
      data: encrypted,
      headers: { "Content-Type": "application/octet-stream" },
    });
    const result = { object, bytes: encrypted.length, at: Date.now() };
    kvSet(db, "backup.last", JSON.stringify(result));
    kvSet(db, PROOFS, JSON.stringify([...proofs(db), { sha256: sha256(proof), at: result.at }].slice(-120)));
    return result;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// Whether a backup restores can only be seen where its private key is. Each one holds a random value
// that nothing here keeps, only its hash. scripts/restore-test.sh sends the value back after a restore
// that passed its checks, which proves it was opened without the owner's Mac needing a login here.

const PROOFS = "backup.proofs";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const proofs = (db: DB) => JSON.parse(kvGet(db, PROOFS) ?? "[]") as { sha256: string; at: number }[];

export interface Restored {
  /** When it was restored, and when that backup was made. */
  at: number;
  backup_at: number;
}

/** Note a restore, if the value is from one of our backups. An old backup doesn't stand in for a newer one already restored. */
export function noteRestored(db: DB, proof: string, now = Date.now()): Restored | undefined {
  const p = proofs(db).find((x) => x.sha256 === sha256(proof));
  if (!p || p.at < (lastRestored(db)?.backup_at ?? 0)) return undefined;
  const r = { at: now, backup_at: p.at };
  kvSet(db, "backup.restored", JSON.stringify(r));
  return r;
}

export function lastRestored(db: DB): Restored | undefined {
  return (JSON.parse(kvGet(db, "backup.restored") ?? "null") as Restored | null) ?? undefined;
}

/** What to say when the weekly restore has stopped, once it has worked at least once. It runs weekly; a Mac can be off for a few days. */
export function restoreOverdue(db: DB, now = Date.now()): string | undefined {
  const r = lastRestored(db);
  const days = r && Math.floor((now - r.backup_at) / (24 * 3600_000));
  return days !== undefined && days > 10 ? `the newest backup known to restore is ${days} days old; scripts/restore-test.sh on the owner's Mac says why` : undefined;
}

export function lastBackup(db: DB): BackupResult | undefined {
  const v = kvGet(db, "backup.last");
  return v ? (JSON.parse(v) as BackupResult) : undefined;
}
