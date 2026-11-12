import { spawn, execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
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
// owner's Mac: ganymede can write backups but can never read them. The bucket's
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
    tar.stdout.pipe(age.stdin);
    tar.stderr.on("data", (d) => (err += d));
    age.stderr.on("data", (d) => (err += d));
    age.stdout.on("data", (d: Buffer) => chunks.push(d));
    let tarCode: number | null = null;
    tar.on("close", (c) => (tarCode = c));
    age.on("close", (c) => {
      // tar exits 1 when a file changed while being read (signal-cli's live data); that's acceptable.
      if (c === 0 && (tarCode === 0 || tarCode === 1)) resolve(Buffer.concat(chunks));
      else reject(new Error(`backup pipeline failed (tar ${tarCode}, age ${c}): ${err.slice(0, 300)}`));
    });
  });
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
    const items = ["mormo.db", ...(existsSync(join(work, "vault.bundle")) ? ["vault.bundle"] : []), ...(existsSync(join(work, "etc-mormo-env")) ? ["etc-mormo-env"] : [])];
    const home = ["config.toml", "secrets", "signal", ".local/share/fonts"].filter((p) => existsSync(join(cfg.home, p)));
    const tarArgs = ["-czf", "-", "-C", work, ...items, "-C", cfg.home, "--exclude=signal/attachments", ...home];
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
    return result;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function lastBackup(db: DB): BackupResult | undefined {
  const v = kvGet(db, "backup.last");
  return v ? (JSON.parse(v) as BackupResult) : undefined;
}

export function dbBytes(cfg: Config): number {
  const p = join(cfg.home, "mormo.db");
  return existsSync(p) ? statSync(p).size : 0;
}
