import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { request } from "node:https";
import type { IncomingMessage } from "node:http";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  ARTIFACTS_MAX_BYTES,
  DOWNLOAD_MAX_BYTES,
  HEARTBEAT_EVERY_MS,
  JobSchema,
  KEEP_DAYS,
  OUTPUT_MAX,
  parseTar,
  PIDS_MAX,
  sourceLabel,
  sourceUrls,
  SPOOL,
  WORKER_MEMORY_MB,
  type Job,
  type Limits,
  type Report,
  type Source,
  type WorkerState,
} from "./research-core.js";
import { checkedTarget, EgressProxy, hostAddresses, type Connector, type Resolver } from "./research-egress.js";

// The research worker (docs/research-runner.md). It runs as its own unprivileged user
// (mormo-research) under its own systemd unit, never as Mormo, and its unit makes Mormo's home,
// config, database and secrets inaccessible to it.
//
// For each job file Mormo queued, it downloads the pinned source over the fetch-mode egress
// policy and hashes it. It then starts the trial in a bubblewrap sandbox, inside a cgroup of
// its own, and writes a report. Downloaded code only ever runs inside that sandbox. The sandbox:
// - has no network interface besides loopback; HTTP(S)_PROXY reaches the egress proxy
//   (research-egress.ts) through a unix socket, and the proxy enforces the network mode,
// - sees /usr read-only, a few certificate files, and its own job directory read-only; no
//   home directories, /var, /srv, /etc/mormo or anything of Mormo's,
// - works in a size-capped tmpfs that disappears with it, with the cgroup capping memory
//   (tmpfs pages count), CPU and processes, and a wall-clock deadline that kills the cgroup.

const SANDBOX_PROXY_PORT = 8080;
/** Inside the sandbox: where the job's read-only files and the tmpfs workdir appear. */
export const SANDBOX = { run: "/run/trial", work: "/work" } as const;

// ── The sandbox ──────────────────────────────────────────────────────────────

/** Relays the sandbox's loopback proxy port to the egress proxy's unix socket. Runs inside. */
export const FORWARDER = `import { createServer, connect } from "node:net";
import { writeFileSync } from "node:fs";
const [sock, port, ready] = process.argv.slice(2);
createServer((c) => {
  const u = connect(sock);
  u.on("error", () => c.destroy());
  c.on("error", () => u.destroy());
  c.pipe(u).pipe(c);
}).listen(Number(port), "127.0.0.1", () => writeFileSync(ready, ""));
`;

/**
 * The script the sandbox runs: unpack the source, start the forwarder, run each command in
 * order (stopping at the first failure), then tar /work/out to fd 4 for the worker. The step
 * markers on stderr come from inside the sandbox, so the report treats them as untrusted.
 */
export function initScript(o: { run: string; work: string; node: string; commands: number; archive: "tgz" | "zip"; port: number }): string {
  const unpack =
    o.archive === "zip"
      ? `python3 -I -m zipfile -e "$R/source" "$W/src"`
      : `tar -xzf "$R/source" -C "$W/src" --strip-components=1 --no-same-owner --no-same-permissions`;
  return `#!/bin/sh
R='${o.run}'
W='${o.work}'
mkdir -p "$W/src" "$W/home" "$W/tmp" "$W/out"
exec 0</dev/null
if ! ${unpack} 4>&-; then echo "@@mormo-step 0 exit=1 (unpack failed)" >&2; exit 90; fi
'${o.node}' "$R/forward.mjs" "$R/egress.sock" ${o.port} "$W/.proxy-ready" >/dev/null 2>&1 4>&- &
fwd=$!
i=0; while [ ! -e "$W/.proxy-ready" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done
cd "$W/src"
rc=0
n=1
while [ $n -le ${o.commands} ]; do
  echo "@@mormo-step $n start" >&2
  ( cd "$W/src" && /bin/sh "$R/cmd-$n.sh" ) 4>&-
  rc=$?
  echo "@@mormo-step $n exit=$rc" >&2
  [ $rc -eq 0 ] || break
  n=$((n+1))
done
tar -C "$W/out" -cf - . >&4 2>/dev/null
exec 4>&-
kill $fwd 2>/dev/null
exit $rc
`;
}

/** Read-only paths the sandbox may see besides its own job directory. Nothing else is bound. */
export const SANDBOX_RO_PATHS = ["/usr", "/etc/ssl", "/etc/ca-certificates", "/etc/alternatives", "/etc/pki"];

/** The bubblewrap command line for one trial. */
export function bwrapArgs(o: { runDir: string; nodePrefix: string; limits: Limits; port?: number }): string[] {
  const port = o.port ?? SANDBOX_PROXY_PORT;
  const proxy = `http://127.0.0.1:${port}`;
  // --unshare-all only tries a user namespace; --uid needs one for certain.
  const a = ["--unshare-all", "--unshare-user", "--die-with-parent", "--new-session", "--clearenv", "--hostname", "trial", "--cap-drop", "ALL", "--uid", "1000", "--gid", "1000"];
  a.push("--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/sbin", "/sbin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64");
  for (const p of SANDBOX_RO_PATHS.slice(1)) a.push("--ro-bind-try", p, p);
  if (!o.nodePrefix.startsWith("/usr/") && o.nodePrefix !== "/usr") a.push("--ro-bind", o.nodePrefix, o.nodePrefix);
  a.push("--proc", "/proc", "--dev", "/dev");
  a.push("--size", String(o.limits.disk_mb * 1024 ** 2), "--tmpfs", SANDBOX.work);
  a.push("--size", String(16 * 1024 ** 2), "--tmpfs", "/tmp");
  a.push("--ro-bind", o.runDir, SANDBOX.run);
  a.push("--ro-bind", join(o.runDir, "passwd"), "/etc/passwd", "--ro-bind", join(o.runDir, "group"), "/etc/group");
  const env: Record<string, string> = {
    PATH: `/usr/local/bin:/usr/bin:/bin:${o.nodePrefix}/bin`,
    HOME: `${SANDBOX.work}/home`,
    TMPDIR: `${SANDBOX.work}/tmp`,
    LANG: "C.UTF-8",
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    npm_config_proxy: proxy,
    npm_config_https_proxy: proxy,
    npm_config_update_notifier: "false",
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
  };
  for (const [k, v] of Object.entries(env)) a.push("--setenv", k, v);
  a.push("--chdir", SANDBOX.work, "--", "/bin/sh", `${SANDBOX.run}/init.sh`);
  return a;
}

// ── The cgroup ───────────────────────────────────────────────────────────────

/**
 * One trial's cgroup under the worker's delegated subtree (Delegate=yes in its unit). Memory
 * includes the tmpfs workdir; swap is off so the cap is real; kill takes every process in it.
 */
export class TrialCgroup {
  readonly dir: string;
  constructor(root: string, id: string, limits: Limits) {
    this.dir = join(root, `trial-${id}`);
    mkdirSync(this.dir);
    writeFileSync(join(this.dir, "memory.max"), String(limits.memory_mb * 1024 ** 2));
    writeFileSync(join(this.dir, "memory.swap.max"), "0");
    writeFileSync(join(this.dir, "cpu.max"), `${Math.round(limits.cpus * 100_000)} 100000`);
    writeFileSync(join(this.dir, "pids.max"), String(PIDS_MAX));
  }
  add(pid: number): void {
    writeFileSync(join(this.dir, "cgroup.procs"), String(pid));
  }
  kill(): void {
    try {
      writeFileSync(join(this.dir, "cgroup.kill"), "1");
    } catch {
      /* already gone */
    }
  }
  private read(f: string): string | null {
    try {
      return readFileSync(join(this.dir, f), "utf8");
    } catch {
      return null;
    }
  }
  peak(): number | null {
    const v = this.read("memory.peak");
    return v === null || !/^\d+/.test(v.trim()) ? null : Number(v.trim());
  }
  oomKills(): number {
    return Number(/^oom_kill (\d+)/m.exec(this.read("memory.events") ?? "")?.[1] ?? 0);
  }
  remove(): void {
    try {
      rmdirSync(this.dir);
    } catch (e) {
      // A real cgroup directory goes with rmdir once empty; the test stand-in is plain files.
      if ((e as NodeJS.ErrnoException).code === "ENOTEMPTY" && !this.dir.startsWith("/sys/fs/cgroup/")) rmSync(this.dir, { recursive: true, force: true });
    }
  }
}

/** Move the worker into a leaf of its delegated cgroup and enable the controllers trials need. Returns the root. */
export function setupCgroupRoot(): string {
  const rel = /^0::(\/.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1];
  if (!rel) throw new Error("not on cgroup v2");
  const root = join("/sys/fs/cgroup", rel);
  mkdirSync(join(root, "worker"), { recursive: true });
  writeFileSync(join(root, "worker", "cgroup.procs"), String(process.pid));
  writeFileSync(join(root, "cgroup.subtree_control"), "+memory +cpu +pids");
  return root;
}

// ── Output capture ───────────────────────────────────────────────────────────

/** Keeps the first and last OUTPUT_MAX/2 bytes of a stream: the start shows setup, the end shows the failure. */
class Capture {
  private head: Buffer[] = [];
  private headLen = 0;
  private tail = Buffer.alloc(0);
  cut = false;
  constructor(private half = OUTPUT_MAX / 2) {}
  add(d: Buffer): void {
    if (this.headLen < this.half) {
      const take = d.subarray(0, this.half - this.headLen);
      this.head.push(take);
      this.headLen += take.length;
      d = d.subarray(take.length);
    }
    if (!d.length) return;
    this.tail = Buffer.concat([this.tail, d]);
    if (this.tail.length > this.half) {
      this.cut = true;
      this.tail = this.tail.subarray(this.tail.length - this.half);
    }
  }
  text(): string {
    return Buffer.concat(this.head).toString("utf8") + (this.cut ? "\n[… cut …]\n" : "") + this.tail.toString("utf8");
  }
}

// ── Downloads ────────────────────────────────────────────────────────────────

export interface Fetched {
  url: string;
  bytes: number;
  sha256: string;
  sha512: string;
}

export type Downloader = (source: Source, dest: string) => Promise<{ url: string; sha256: string; published_sha256: string | null; commit: string | null; bytes: number; archive: "tgz" | "zip" }>;

/** GET over the fetch-mode policy: each hop's address is checked and is the one connected to. */
async function get(url: string, hostIps: ReadonlySet<string>, resolve: Resolver | undefined, accept: string, maxBytes: number, dest?: string): Promise<Fetched & { body?: Buffer }> {
  for (let hop = 0; hop < 6; hop++) {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.port || u.username) throw new Error(`refused ${u.protocol}//${u.host}`);
    const t = await checkedTarget(u.hostname, 443, "fetch", hostIps, resolve);
    if (!t.ok) throw new Error(`refused ${u.hostname}: ${t.reason}`);
    const res = await new Promise<IncomingMessage>((ok, fail) => {
      const req = request({ host: t.ip, servername: u.hostname, port: 443, path: u.pathname + u.search, headers: { Host: u.hostname, "User-Agent": "mormo-research", Accept: accept }, timeout: 60_000 }, ok);
      req.on("timeout", () => req.destroy(new Error("timed out")));
      req.on("error", fail);
      req.end();
    });
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      url = new URL(res.headers.location, u).href;
      continue;
    }
    if (status !== 200) {
      res.resume();
      throw new Error(`${u.hostname} answered ${status}`);
    }
    const h256 = createHash("sha256");
    const h512 = createHash("sha512");
    const chunks: Buffer[] = [];
    const file = dest ? createWriteStream(dest, { mode: 0o640 }) : null;
    let bytes = 0;
    await new Promise<void>((ok, fail) => {
      res.on("data", (d: Buffer) => {
        bytes += d.length;
        if (bytes > maxBytes) return res.destroy(new Error(`over ${maxBytes} bytes`));
        h256.update(d);
        h512.update(d);
        if (file) file.write(d);
        else chunks.push(d);
      });
      res.on("end", () => (file ? file.end(ok) : ok()));
      res.on("error", fail);
    });
    return { url, bytes, sha256: h256.digest("hex"), sha512: h512.digest("base64"), body: file ? undefined : Buffer.concat(chunks) };
  }
  throw new Error("too many redirects");
}

/** Download a pinned source and check it against the registry's own hash where there is one. */
export function downloader(hostIps: ReadonlySet<string>, resolve?: Resolver): Downloader {
  return async (s, dest) => {
    const urls = sourceUrls(s);
    if (s.kind === "github") {
      // The commit the tag points at now, so the report says exactly what ran; the archive is
      // then fetched by that commit. A lookup failure (rate limit) falls back to the tag.
      let commit: string | null = null;
      try {
        const r = await get(urls.meta!, hostIps, resolve, "application/vnd.github.sha", 4096);
        const t = r.body!.toString("utf8").trim();
        if (/^[0-9a-f]{40}$/.test(t)) commit = t;
      } catch {
        /* keep the tag */
      }
      const archive = commit ? `https://codeload.github.com/${s.repo}/tar.gz/${commit}` : urls.archive!;
      const f = await get(archive, hostIps, resolve, "application/octet-stream", DOWNLOAD_MAX_BYTES, dest);
      return { url: f.url, sha256: f.sha256, published_sha256: null, commit, bytes: f.bytes, archive: "tgz" };
    }
    const meta = JSON.parse((await get(urls.meta!, hostIps, resolve, "application/json", 8 * 1024 ** 2)).body!.toString("utf8")) as Record<string, unknown>;
    if (s.kind === "npm") {
      const dist = (meta.dist ?? {}) as { tarball?: string; integrity?: string };
      if (!dist.tarball) throw new Error("registry has no tarball for that version");
      const f = await get(dist.tarball, hostIps, resolve, "application/octet-stream", DOWNLOAD_MAX_BYTES, dest);
      if (dist.integrity?.startsWith("sha512-") && dist.integrity.slice(7) !== f.sha512) throw new Error("tarball doesn't match the registry's sha512 integrity");
      return { url: f.url, sha256: f.sha256, published_sha256: null, commit: null, bytes: f.bytes, archive: "tgz" };
    }
    // PyPI: the sdist if there is one, else a pure-Python wheel, else any wheel.
    type File = { packagetype?: string; url?: string; filename?: string; digests?: { sha256?: string } };
    const files = (Array.isArray(meta.urls) ? meta.urls : []) as File[];
    const pick = files.find((f) => f.packagetype === "sdist" && f.filename?.endsWith(".tar.gz")) ?? files.find((f) => f.filename?.endsWith("-none-any.whl")) ?? files.find((f) => f.filename?.endsWith(".whl"));
    if (!pick?.url) throw new Error("PyPI has no sdist or wheel for that version");
    const f = await get(pick.url, hostIps, resolve, "application/octet-stream", DOWNLOAD_MAX_BYTES, dest);
    const published = pick.digests?.sha256?.toLowerCase() ?? null;
    if (published && published !== f.sha256) throw new Error("file doesn't match PyPI's sha256");
    return { url: f.url, sha256: f.sha256, published_sha256: published, commit: null, bytes: f.bytes, archive: pick.filename!.endsWith(".whl") ? "zip" : "tgz" };
  };
}

/**
 * A downloader that keeps the last source it fetched, for browse_page: the same pinned browser for
 * every page. Only an exact registry version is kept, since that can't change, and the copy's hash is
 * checked before each use. The directory is the worker's own; sandboxes never see it.
 */
export function keepingDownloader(download: Downloader, dir: string): Downloader {
  type Kept = { source: string; got: Awaited<ReturnType<Downloader>> };
  const meta = join(dir, "source.json");
  return async (s, dest) => {
    const source = sourceLabel(s);
    try {
      const k = JSON.parse(readFileSync(meta, "utf8")) as Kept;
      const file = join(dir, k.got.sha256);
      if (k.source === source && createHash("sha256").update(readFileSync(file)).digest("hex") === k.got.sha256) {
        copyFileSync(file, dest);
        return k.got;
      }
    } catch {
      /* nothing kept yet, or not usable: download it */
    }
    const got = await download(s, dest);
    if (s.kind === "github") return got;
    try {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      copyFileSync(dest, join(dir, got.sha256));
      writeFileSync(meta, JSON.stringify({ source, got } satisfies Kept));
    } catch (e) {
      console.error(`couldn't keep ${source}: ${e}`);
    }
    return got;
  };
}

// ── Running a job ────────────────────────────────────────────────────────────

export interface RunDeps {
  spool: string;
  hostIps: ReadonlySet<string>;
  download: Downloader;
  /** Where trial cgroups go: the worker's delegated cgroup in production, a stand-in directory in tests. */
  cgroupRoot: string;
  /** The command that runs the init script; bubblewrap in production. Tests run it unsandboxed with their own paths. */
  sandbox?: (p: { runDir: string; limits: Limits; port: number }) => { argv: string[]; run: string; work: string; port: number };
  resolve?: Resolver;
  connect?: Connector;
  now?: () => number;
  /** Grace after the deadline for the kill to land. */
  killGraceMs?: number;
}

const nodePrefix = () => dirname(dirname(process.execPath));

/** Run one job to a report. Everything it creates in the work dir is removed before it returns. */
export async function runJob(job: Job, d: RunDeps): Promise<Report> {
  const now = d.now ?? (() => Date.now());
  const started = now();
  const jobDir = join(d.spool, SPOOL.work, job.id);
  const runDir = join(jobDir, "run");
  rmSync(jobDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const report: Report = {
    id: job.id,
    status: "error",
    source: { label: sourceLabel(job.source), url: null, sha256: null, published_sha256: null, commit: null, bytes: null },
    exit_code: null,
    signal: null,
    wall_ms: 0,
    peak_memory_bytes: null,
    oom_kills: 0,
    requests: [],
    requests_dropped: 0,
    started_at: started,
    finished_at: started,
    error: null,
    stdout: "",
    stderr: "",
    output_truncated: false,
    steps: [],
    artifacts: [],
    artifacts_dropped: 0,
  };
  let proxy: EgressProxy | undefined;
  let cg: TrialCgroup | undefined;
  try {
    let dl: Awaited<ReturnType<Downloader>>;
    try {
      dl = await d.download(job.source, join(runDir, "source"));
    } catch (e) {
      report.status = "download_failed";
      report.error = String((e as Error).message ?? e).slice(0, 2000);
      return report;
    }
    report.source = { ...report.source, url: dl.url, sha256: dl.sha256, published_sha256: dl.published_sha256, commit: dl.commit, bytes: dl.bytes };

    const sb = d.sandbox
      ? d.sandbox({ runDir, limits: job.limits, port: SANDBOX_PROXY_PORT })
      : { argv: ["bwrap", ...bwrapArgs({ runDir, nodePrefix: nodePrefix(), limits: job.limits })], run: SANDBOX.run, work: SANDBOX.work, port: SANDBOX_PROXY_PORT };
    job.commands.forEach((c, i) => writeFileSync(join(runDir, `cmd-${i + 1}.sh`), `${c}\n`, { mode: 0o644 }));
    writeFileSync(join(runDir, "init.sh"), initScript({ run: sb.run, work: sb.work, node: process.execPath, commands: job.commands.length, archive: dl.archive, port: sb.port }), { mode: 0o644 });
    writeFileSync(join(runDir, "forward.mjs"), FORWARDER, { mode: 0o644 });
    writeFileSync(join(runDir, "passwd"), "trial:x:1000:1000:trial:/work/home:/bin/sh\n", { mode: 0o644 });
    writeFileSync(join(runDir, "group"), "trial:x:1000:\n", { mode: 0o644 });

    proxy = new EgressProxy({ mode: job.network, hostIps: d.hostIps, resolve: d.resolve, connect: d.connect, now });
    await proxy.listen(join(runDir, "egress.sock"));
    cg = new TrialCgroup(d.cgroupRoot, job.id, job.limits);

    // The child waits on fd 3 until it's in the trial's cgroup, so nothing it starts runs outside the limits.
    const [bin, ...args] = sb.argv;
    const child = spawn("/bin/sh", ["-c", 'read -r _ <&3; exec 3<&-; exec "$@"', "gate", bin!, ...args], { stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"], detached: true, env: { PATH: "/usr/local/bin:/usr/bin:/bin" } });
    cg.add(child.pid!);
    (child.stdio[3] as NodeJS.WritableStream).end("go\n");
    const out = new Capture();
    const err = new Capture();
    child.stdout!.on("data", (b: Buffer) => out.add(b));
    child.stderr!.on("data", (b: Buffer) => err.add(b));
    const tar: Buffer[] = [];
    let tarBytes = 0;
    (child.stdio[4] as Readable).on("data", (b: Buffer) => {
      if (tarBytes <= ARTIFACTS_MAX_BYTES + 1024 * 1024) tar.push(b);
      tarBytes += b.length;
    });
    let timedOut = false;
    const kill = () => {
      cg!.kill();
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        /* gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, job.limits.time_s * 1000);
    // Exit, not close: something the trial left running could hold the pipes open. Whatever
    // is left goes with the kill, and the pipes get a moment to drain.
    const closed = new Promise<void>((ok) => child.on("close", () => ok()));
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((ok) => child.on("exit", (c, s) => ok([c, s])));
    clearTimeout(timer);
    kill();
    await Promise.race([closed, new Promise((ok) => setTimeout(ok, d.killGraceMs ?? 2000))]);

    report.exit_code = code;
    report.signal = signal;
    report.peak_memory_bytes = cg.peak();
    report.oom_kills = cg.oomKills();
    report.stdout = out.text();
    report.stderr = err.text();
    report.output_truncated = out.cut || err.cut;
    report.steps = [...report.stderr.matchAll(/^@@mormo-step (\d+) exit=(\d+)/gm)].slice(0, 20).map((m) => ({ step: Number(m[1]), exit_code: Number(m[2]) }));
    report.status = timedOut ? "timeout" : report.oom_kills > 0 ? "memory_limit" : code === 0 ? "passed" : "failed";
    if (timedOut) report.error = `killed at the ${job.limits.time_s} s limit`;
    else if (report.oom_kills) report.error = `killed at the ${job.limits.memory_mb} MB memory limit`;

    if (!timedOut) {
      const { files, dropped } = parseTar(Buffer.concat(tar).subarray(0, ARTIFACTS_MAX_BYTES + 1024 * 1024));
      const artDir = join(d.spool, SPOOL.results, job.id, "artifacts");
      mkdirSync(artDir, { recursive: true });
      for (const f of files) writeFileSync(join(artDir, f.name), f.data, { mode: 0o640 });
      report.artifacts = files.map((f) => ({ name: f.name, bytes: f.data.length, sha256: createHash("sha256").update(f.data).digest("hex") }));
      report.artifacts_dropped = dropped + (tarBytes > ARTIFACTS_MAX_BYTES ? 1 : 0);
    }
    return report;
  } catch (e) {
    report.status = "error";
    report.error = String((e as Error).message ?? e).slice(0, 2000);
    return report;
  } finally {
    if (proxy) {
      report.requests = proxy.log.slice(0, 2000);
      report.requests_dropped = proxy.dropped;
      await proxy.close();
    }
    if (cg) cg.remove();
    rmSync(jobDir, { recursive: true, force: true });
    report.finished_at = now();
    report.wall_ms = report.finished_at - started;
  }
}

/** Write a report where Mormo reads it, atomically: report.json appearing means the job is done. */
export function writeReport(spool: string, r: Report): void {
  const dir = join(spool, SPOOL.results, r.id);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.report-${randomBytes(4).toString("hex")}`);
  writeFileSync(tmp, JSON.stringify(r), { mode: 0o640 });
  renameSync(tmp, join(dir, "report.json"));
}

/** Results (reports and artifacts) older than KEEP_DAYS go. */
export function sweepResults(spool: string, now: number): number {
  const dir = join(spool, SPOOL.results);
  let n = 0;
  for (const id of existsSync(dir) ? readdirSync(dir) : []) {
    const p = join(dir, id);
    if (now - statSync(p).mtimeMs > KEEP_DAYS * 86400_000) {
      rmSync(p, { recursive: true, force: true });
      n++;
    }
  }
  return n;
}

/**
 * Jobs Mormo queued that have no result yet, oldest first. A job file the worker can't read or
 * parse gets an "error" report saying why (so research_report shows it rather than "queued"
 * forever) and one log line with the job id and errno. The log never carries the file's
 * contents: JSON.parse's message quotes them, so only the kind of failure is kept.
 */
export function pendingJobs(
  spool: string,
  { log = (l: string) => console.error(l), now = () => Date.now(), read = (p: string) => readFileSync(p, "utf8") }: { log?: (line: string) => void; now?: () => number; read?: (path: string) => string } = {},
): Job[] {
  const dir = join(spool, SPOOL.jobs);
  const out: Job[] = [];
  for (const f of existsSync(dir) ? readdirSync(dir) : []) {
    const m = /^([a-z0-9]{12})\.json$/.exec(f);
    if (!m || existsSync(join(spool, SPOOL.results, m[1]!, "report.json"))) continue;
    const id = m[1]!;
    let text: string;
    try {
      text = read(join(dir, f));
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "unknown";
      // Swept by Mormo between readdir and read: gone, not broken.
      if (code === "ENOENT") continue;
      log(`research job ${id}: can't read job file (${code}); marked failed`);
      const why = code === "EACCES" ? "permission denied: Mormo must write job files group-readable, mode 0640" : code;
      failJob(spool, id, `The research worker couldn't read this job's file (${why}). Queue the trial again once that's fixed.`, now());
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      log(`research job ${id}: job file isn't valid JSON; marked failed`);
      failJob(spool, id, "The research worker couldn't parse this job's file (not valid JSON). Queue the trial again.", now());
      continue;
    }
    const job = JobSchema.safeParse(parsed);
    if (!job.success || job.data.id !== id) {
      // Field paths only: zod's messages are about types, but paths are ours and never data.
      const where = job.success ? "id doesn't match the file name" : `bad fields: ${[...new Set(job.error.issues.map((i) => i.path.join(".") || "(top level)"))].join(", ").slice(0, 200)}`;
      log(`research job ${id}: job file doesn't match the job format (${where}); marked failed`);
      failJob(spool, id, `The research worker couldn't parse this job's file (${where}). Queue the trial again.`, now());
      continue;
    }
    out.push(job.data);
  }
  return out.sort((a, b) => a.created_at - b.created_at);
}

/**
 * Which waiting jobs (oldest first) start now, given what's running. One trial at a time, as ever;
 * pages run beside it and each other, as many as fit in the worker's memory. A trial that's next but
 * doesn't fit yet holds back the pages behind it, so a run of lookups can't keep it waiting.
 */
export function startable(waiting: Job[], running: Job[]): Job[] {
  const go: Job[] = [];
  let used = running.reduce((n, j) => n + j.limits.memory_mb, 0);
  let trial = running.some((j) => j.lane !== "page");
  for (const j of waiting) {
    if (running.some((r) => r.id === j.id) || (j.lane !== "page" && trial)) continue;
    if (used + j.limits.memory_mb > WORKER_MEMORY_MB) {
      if (j.lane !== "page") break;
      continue;
    }
    used += j.limits.memory_mb;
    if (j.lane !== "page") trial = true;
    go.push(j);
  }
  return go;
}

/** An "error" report for a job that never ran because its file couldn't be used. */
function failJob(spool: string, id: string, reason: string, at: number): void {
  writeReport(spool, {
    id,
    status: "error",
    source: { label: "unknown (bad job file)", url: null, sha256: null, published_sha256: null, commit: null, bytes: null },
    exit_code: null,
    signal: null,
    wall_ms: 0,
    peak_memory_bytes: null,
    oom_kills: 0,
    requests: [],
    requests_dropped: 0,
    started_at: at,
    finished_at: at,
    error: reason,
    stdout: "",
    stderr: "",
    output_truncated: false,
    steps: [],
    artifacts: [],
    artifacts_dropped: 0,
  });
}

// ── Setup checks and the main loop ───────────────────────────────────────────

/** What must work before any job runs. Mormo reads these from the heartbeat and refuses trials until all pass. */
export function setupChecks(spool: string, cgroupRoot: string | null, cgroupError: string | null): WorkerState["checks"] {
  const checks: WorkerState["checks"] = {};
  const probe = spawnSync("bwrap", ["--unshare-all", "--die-with-parent", "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--size", "1048576", "--tmpfs", "/work", "--proc", "/proc", "--dev", "/dev", "--", "/bin/true"], { timeout: 10_000, encoding: "utf8" });
  checks.bubblewrap = probe.status === 0 ? { ok: true, detail: "user namespaces and tmpfs size work" } : { ok: false, detail: (probe.error?.message ?? probe.stderr ?? `exit ${probe.status}`).slice(0, 500) };
  checks.cgroup = cgroupRoot ? { ok: true, detail: cgroupRoot } : { ok: false, detail: (cgroupError ?? "no delegated cgroup").slice(0, 500) };
  for (const sub of [SPOOL.results, SPOOL.state, SPOOL.work]) {
    try {
      const f = join(spool, sub, `.probe-${process.pid}`);
      writeFileSync(f, "");
      rmSync(f);
      checks[`spool_${sub}`] = { ok: true, detail: "writable" };
    } catch (e) {
      checks[`spool_${sub}`] = { ok: false, detail: String(e).slice(0, 500) };
    }
  }
  return checks;
}

/** package.json's version plus the first 12 hex of this file's sha256: changes with every deploy that changes the worker. */
export function workerVersion(file = fileURLToPath(import.meta.url)): string {
  let pkg = "?";
  try {
    pkg = String((JSON.parse(readFileSync(join(dirname(file), "..", "package.json"), "utf8")) as { version?: string }).version ?? "?");
  } catch {}
  let code = "unknown";
  try {
    code = createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 12);
  } catch {}
  return `${pkg}+${code}`.slice(0, 100);
}

async function main(): Promise<void> {
  const spool = process.env.MORMO_RESEARCH_SPOOL ?? "/srv/mormo-research";
  const hostIps = hostAddresses((process.env.MORMO_RESEARCH_HOST_IPS ?? "").split(","));
  let cgroupRoot: string | null = null;
  let cgroupError: string | null = null;
  try {
    cgroupRoot = setupCgroupRoot();
  } catch (e) {
    cgroupError = String(e);
  }
  const checks = setupChecks(spool, cgroupRoot, cgroupError);
  const ready = Object.values(checks).every((c) => c.ok);
  let current: string | null = null;
  const version = workerVersion();
  const beat = () => {
    const s: WorkerState = { at: Date.now(), pid: process.pid, checks, current, version };
    const tmp = join(spool, SPOOL.state, ".worker.tmp");
    try {
      writeFileSync(tmp, JSON.stringify(s), { mode: 0o640 });
      renameSync(tmp, join(spool, SPOOL.state, "worker.json"));
    } catch (e) {
      console.error(`heartbeat failed: ${e}`);
    }
  };
  beat();
  // A timer, not the job loop: a download or trial can take many minutes, and the heartbeat must
  // keep saying the worker is alive through it.
  setInterval(beat, HEARTBEAT_EVERY_MS).unref();
  if (!ready) console.error(`setup checks failed: ${JSON.stringify(checks)}`);
  if (!ready) return void setInterval(() => {}, 60_000); // stays up, so the heartbeat says why
  const download = downloader(hostIps);
  const forPages = keepingDownloader(download, join(spool, SPOOL.work, "browser"));
  const running = new Map<string, Job>();
  const run = async (job: Job) => {
    const page = job.lane === "page";
    if (!page) (current = job.id), beat();
    writeReport(spool, await runJob(job, { spool, hostIps, download: page ? forPages : download, cgroupRoot: cgroupRoot! }));
    running.delete(job.id);
    if (!page) (current = null), beat();
    look();
  };
  const look = () => {
    for (const job of startable(pendingJobs(spool), [...running.values()])) {
      running.set(job.id, job);
      void run(job); // it throws only if the report can't be written: that ends the worker, and systemd starts it again
    }
  };
  // Told when a job file appears, so a page starts at once; the timer is for a missed notice.
  watch(join(spool, SPOOL.jobs), look).on("error", (e) => console.error(`watching the queue failed: ${e}`));
  setInterval(() => (sweepResults(spool, Date.now()), look()), 5000);
  look();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void main();
