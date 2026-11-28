import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, relative, resolve } from "node:path";
import { GB, JOB_ID, JobFile, type JobState, overCap, parseMagnet, vpnState, type VpnState, type WorkerState } from "./magnet-core.js";

// The torrent worker. It runs as its own unprivileged user (mormo-torrent) in a network namespace
// whose only way out is the WireGuard interface (docs/magnet-fetch.md), and reads nothing of
// Mormo's: no config, database, secrets or vault, only the spool directory (magnet-core.ts).
// It drives aria2c over JSON-RPC on loopback with a random secret.
//
// The VPN is checked before aria2c starts and every few seconds after. Down at start: it writes
// why to worker.json and exits, so systemd retries later. Down mid-job: every download is
// force-paused at once and resumes only when the tunnel is back. The namespace is the kill switch
// (no tunnel, no network); pausing keeps aria2c from piling up failed connections meanwhile.
//
// Downloaded files are never opened beyond aria2c writing them: no extraction, no execution.

const env = process.env;
const SPOOL = resolve(env.MORMO_MAGNET_SPOOL ?? "/srv/mormo-magnet");
/** A hard ceiling whatever a job file asks for. */
const MAX_BYTES = Number(env.MORMO_MAGNET_MAX_BYTES ?? 20 * GB);
const ARIA2 = env.MORMO_MAGNET_ARIA2 ?? "aria2c";
const TICK_MS = 3000;

const dirs = { jobs: join(SPOOL, "jobs"), state: join(SPOOL, "state"), data: join(SPOOL, "data") };

function writeJson(path: string, v: unknown): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(v), { mode: 0o640 });
  renameSync(tmp, path);
}

const heartbeat = (v: VpnState) => writeJson(join(dirs.state, "worker.json"), { vpn: v.ok ? "up" : "down", iface: v.iface, reason: v.ok ? undefined : v.reason, at: Date.now() } satisfies WorkerState);

async function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => ok(port));
    });
    s.on("error", fail);
  });
}

class Aria2 {
  private proc?: ChildProcess;
  private port = 0;
  private secret = randomBytes(24).toString("hex");

  async start(iface: string): Promise<void> {
    this.port = await freePort();
    this.proc = spawn(
      ARIA2,
      [
        "--enable-rpc",
        `--rpc-listen-port=${this.port}`,
        "--rpc-listen-all=false",
        `--rpc-secret=${this.secret}`,
        // Defence in depth: bind to the tunnel's address. The namespace is what guarantees it.
        `--interface=${iface}`,
        "--disable-ipv6=true",
        // Local peer discovery multicasts on whatever LAN is attached; there should be none, and it stays off.
        "--bt-enable-lpd=false",
        // Stop after metadata, so the size is checked before a byte of content comes down.
        "--pause-metadata=true",
        "--follow-torrent=mem",
        "--bt-save-metadata=false",
        // seed-ratio 0.0 means "seed forever" to aria2; seed-time 0 is what stops at completion.
        // Each job sets its own ratio (with a time cap) once its metadata is in.
        "--seed-time=0",
        "--file-allocation=none",
        "--auto-file-renaming=false",
        "--allow-overwrite=false",
        "--max-concurrent-downloads=3",
        // In state/, the worker's own directory: the spool root is root's, so the worker can't
        // swap out jobs/ (Mormo's) for a link.
        `--dht-file-path=${join(dirs.state, "dht.dat")}`,
        `--dir=${dirs.data}`,
        "--console-log-level=warn",
        "--summary-interval=0",
      ],
      { stdio: ["ignore", "inherit", "inherit"] },
    );
    this.proc.on("exit", (code) => {
      console.error(`magnet-worker: aria2c exited (${code}); exiting so systemd restarts us`);
      process.exit(1);
    });
    for (let i = 0; i < 50; i++) {
      try {
        await this.call("aria2.getVersion");
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    throw new Error("aria2c didn't come up");
  }

  async call<T = unknown>(method: string, ...params: unknown[]): Promise<T> {
    const res = await fetch(`http://127.0.0.1:${this.port}/jsonrpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "w", method, params: [`token:${this.secret}`, ...params] }),
    });
    const j = (await res.json()) as { result?: T; error?: { message: string } };
    if (j.error) throw new Error(j.error.message);
    return j.result as T;
  }
}

interface Status {
  gid: string;
  status: "active" | "waiting" | "paused" | "error" | "complete" | "removed";
  totalLength: string;
  completedLength: string;
  downloadSpeed: string;
  connections: string;
  followedBy?: string[];
  errorMessage?: string;
  bittorrent?: { info?: { name?: string } };
  files?: { path: string; length: string }[];
}

interface Tracked {
  job: JobFile;
  metaGid?: string;
  gid?: string;
  state: JobState["state"];
  name?: string;
  files?: { path: string; size: number }[];
  total?: number;
  error?: string;
}

class Worker {
  private jobs = new Map<string, Tracked>();
  private vpnUp = false;

  constructor(private aria: Aria2) {}

  private writeState(id: string, t: Tracked, s?: Status): void {
    const total = s ? Number(s.totalLength) : t.total;
    const done = s ? Number(s.completedLength) : undefined;
    const speed = s ? Number(s.downloadSpeed) : undefined;
    const st: JobState = {
      id,
      state: t.state,
      name: t.name?.slice(0, 500),
      total_bytes: total || undefined,
      done_bytes: done,
      peers: s ? Number(s.connections) : undefined,
      speed_bps: speed,
      eta_s: speed && total && done !== undefined && total > done ? Math.round((total - done) / speed) : undefined,
      files: t.files,
      error: t.error?.slice(0, 500),
      at: Date.now(),
    };
    writeJson(join(dirs.state, `${id}.json`), st);
  }

  private async drop(id: string, t: Tracked): Promise<void> {
    for (const g of [t.metaGid, t.gid]) {
      if (!g) continue;
      await this.aria.call("aria2.forceRemove", g).catch(() => undefined);
      await this.aria.call("aria2.removeDownloadResult", g).catch(() => undefined);
    }
    rmSync(join(dirs.data, id), { recursive: true, force: true });
  }

  async tick(): Promise<void> {
    const v = vpnState(env);
    heartbeat(v);
    if (!v.ok && this.vpnUp) await this.aria.call("aria2.forcePauseAll").catch((e) => console.error("magnet-worker: pause failed", e));
    if (v.ok && !this.vpnUp) {
      for (const t of this.jobs.values()) if (t.state === "downloading" || t.state === "paused") await this.resume(t);
    }
    this.vpnUp = v.ok;

    // Reconcile with the job files: they are what Mormo wants.
    const wanted = new Map<string, JobFile>();
    for (const f of readdirSync(dirs.jobs)) {
      const m = /^([a-z0-9]{10})\.json$/.exec(f);
      if (!m) continue;
      try {
        wanted.set(m[1]!, JobFile.parse(JSON.parse(readFileSync(join(dirs.jobs, f), "utf8"))));
      } catch (e) {
        console.error(`magnet-worker: bad job file ${f}`, String(e));
      }
    }
    for (const [id, t] of this.jobs) {
      if (wanted.has(id)) continue;
      await this.drop(id, t);
      rmSync(join(dirs.state, `${id}.json`), { force: true });
      this.jobs.delete(id);
    }
    // Leftovers from before a restart, for jobs Mormo no longer wants.
    for (const f of readdirSync(dirs.data)) if (JOB_ID.test(f) && !wanted.has(f)) rmSync(join(dirs.data, f), { recursive: true, force: true });
    for (const f of readdirSync(dirs.state)) {
      const m = /^([a-z0-9]{10})\.json$/.exec(f);
      if (m && !wanted.has(m[1]!)) rmSync(join(dirs.state, f), { force: true });
    }

    for (const [id, job] of wanted) {
      let t = this.jobs.get(id);
      if (!t) {
        t = { job, state: "queued" };
        this.jobs.set(id, t);
        try {
          const mg = parseMagnet(job.magnet);
          t.name = mg.name;
        } catch (e) {
          t.state = "failed";
          t.error = (e as Error).message;
        }
      }
      try {
        await this.step(id, t, v.ok);
      } catch (e) {
        console.error(`magnet-worker: job ${id}`, String(e));
      }
    }
  }

  private async resume(t: Tracked): Promise<void> {
    if (t.gid) await this.aria.call("aria2.unpause", t.gid).catch(() => undefined);
    else if (t.metaGid) await this.aria.call("aria2.unpause", t.metaGid).catch(() => undefined);
    if (t.state === "paused") t.state = t.gid ? "downloading" : "metadata";
  }

  private async step(id: string, t: Tracked, vpnOk: boolean): Promise<void> {
    if (["complete", "rejected", "failed"].includes(t.state)) return this.writeState(id, t);
    if (!vpnOk) {
      if (t.state !== "queued") t.state = "paused";
      t.error = "VPN is down; paused";
      return this.writeState(id, t);
    }
    t.error = undefined;
    if (!t.metaGid) {
      const dir = join(dirs.data, id);
      mkdirSync(dir, { recursive: true, mode: 0o750 });
      t.metaGid = await this.aria.call<string>("aria2.addUri", [parseMagnet(t.job.magnet).uri], { dir });
      t.state = "metadata";
      return this.writeState(id, t);
    }
    if (!t.gid) {
      const meta = await this.aria.call<Status>("aria2.tellStatus", t.metaGid);
      if (meta.status === "error") {
        t.state = "failed";
        t.error = `couldn't get the torrent's metadata: ${meta.errorMessage ?? "unknown error"}`;
        return this.writeState(id, t);
      }
      const next = meta.followedBy?.[0];
      if (!next) return this.writeState(id, t, meta);
      t.gid = next;
      const s = await this.aria.call<Status>("aria2.tellStatus", t.gid);
      const base = join(dirs.data, id);
      t.total = Number(s.totalLength);
      t.name = s.bittorrent?.info?.name ?? t.name;
      t.files = (s.files ?? []).map((f) => ({ path: relative(base, f.path), size: Number(f.length) }));
      // The cap, as soon as the size is known: nothing of the content has been fetched yet.
      const why = overCap(t.total, Math.min(t.job.max_bytes, MAX_BYTES), t.job.quota_left_bytes);
      if (why) {
        await this.drop(id, t);
        t.state = "rejected";
        t.error = why;
        return this.writeState(id, t);
      }
      // Ratio 0: stop at completion (seed-time 0). Otherwise seed up to the ratio, for at most an hour.
      const r = t.job.seed_ratio;
      await this.aria.call("aria2.changeOption", t.gid, r > 0 ? { "seed-ratio": String(r), "seed-time": "60" } : { "seed-time": "0" });
      await this.aria.call("aria2.unpause", t.gid);
      t.state = "downloading";
      return this.writeState(id, t, s);
    }
    const s = await this.aria.call<Status>("aria2.tellStatus", t.gid);
    if (s.status === "complete") t.state = "complete";
    else if (s.status === "error" || s.status === "removed") {
      t.state = "failed";
      t.error = s.errorMessage ?? "download stopped";
    } else if (s.status === "paused") {
      // Paused by us during a VPN drop; the tunnel is back, so carry on.
      await this.aria.call("aria2.unpause", t.gid).catch(() => undefined);
      t.state = "downloading";
    } else t.state = "downloading";
    this.writeState(id, t, s);
  }
}

async function main(): Promise<void> {
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  const v = vpnState(env);
  if (!v.ok) {
    // Refuse to start. The heartbeat says why, for Mormo's ops page and magnet_status.
    heartbeat(v);
    console.error(`magnet-worker: not starting: ${v.reason}`);
    process.exit(2);
  }
  const aria = new Aria2();
  await aria.start(v.iface);
  const w = new Worker(aria);
  for (;;) {
    try {
      await w.tick();
    } catch (e) {
      console.error("magnet-worker: tick failed", String(e));
    }
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
}

// Only when run as the worker, so tests can import the module without starting anything.
if (process.argv[1] && resolve(process.argv[1]).replace(/\.ts$/, ".js").endsWith("magnet-worker.js")) {
  main().catch((e) => {
    console.error("magnet-worker: fatal", e);
    process.exit(1);
  });
}
