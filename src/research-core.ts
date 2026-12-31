import { z } from "zod";
import { isIP } from "node:net";
import { privateAddress } from "./net.js";

// Research trials (docs/research-runner.md): what Mormo's side (research.ts) and the worker
// (research-worker.ts) share. That covers the job and report formats, the spool layout, the
// limits, and the egress policy the worker's proxy enforces.
//
// Everything a trial produces is untrusted data: the code is a stranger's, and so is anything
// it printed. Only the measurements the worker takes from outside the sandbox (wall time, peak
// memory, the exit status, the proxy's request log, the download's sha256) are the worker's own.

// ── Sources ──────────────────────────────────────────────────────────────────

// Pinned only: a tag or a full commit for GitHub, an exact version for npm and PyPI. Ranges,
// branches and "latest" would make a trial's result say nothing about what a later build installs.
const GithubRepo = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/, "owner/name");
const GitRef = z
  .string()
  .regex(/^[A-Za-z0-9._][A-Za-z0-9._\/-]{0,99}$/, "a tag or a 40-character commit")
  .refine((s) => !s.includes("..") && !s.endsWith("/") && !s.endsWith(".lock"), "not a valid tag")
  .refine((s) => !/^(main|master|develop|dev|trunk|HEAD)$/i.test(s), "a branch isn't pinned; give a tag or a commit");
const NpmName = z.string().max(214).regex(/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/, "an npm package name");
const NpmVersion = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/, "an exact version like 1.2.3");
const PypiName = z.string().max(100).regex(/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/, "a PyPI project name");
const PypiVersion = z.string().regex(/^(?:\d+!)?\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?$/, "an exact version like 1.2.3");

export const SourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("github"), repo: GithubRepo, ref: GitRef }),
  z.strictObject({ kind: z.literal("npm"), name: NpmName, version: NpmVersion }),
  z.strictObject({ kind: z.literal("pypi"), name: PypiName, version: PypiVersion }),
]);
export type Source = z.infer<typeof SourceSchema>;

export function sourceLabel(s: Source): string {
  return s.kind === "github" ? `github:${s.repo}@${s.ref}` : `${s.kind}:${s.name}@${s.version}`;
}

/** Where the worker looks up or downloads a source. Every host here is on the fetch list. */
export function sourceUrls(s: Source): { meta?: string; archive?: string } {
  if (s.kind === "github") return { meta: `https://api.github.com/repos/${s.repo}/commits/${encodeURIComponent(s.ref)}`, archive: `https://codeload.github.com/${s.repo}/tar.gz/${encodeURIComponent(s.ref)}` };
  if (s.kind === "npm") return { meta: `https://registry.npmjs.org/${s.name.replace("/", "%2f")}/${s.version}` };
  return { meta: `https://pypi.org/pypi/${s.name}/${s.version}/json` };
}

// ── Limits ───────────────────────────────────────────────────────────────────

export const LIMIT_MAX = { time_s: 1800, memory_mb: 4096, cpus: 2, disk_mb: 4096 } as const;
export const LimitsSchema = z
  .strictObject({
    time_s: z.number().int().min(10).max(LIMIT_MAX.time_s).default(600),
    memory_mb: z.number().int().min(128).max(LIMIT_MAX.memory_mb).default(1024),
    cpus: z.number().min(0.25).max(LIMIT_MAX.cpus).default(1),
    disk_mb: z.number().int().min(64).max(LIMIT_MAX.disk_mb).default(1024),
  })
  .prefault({});
export type Limits = z.infer<typeof LimitsSchema>;
/** What the jobs running at once may use between them: the worker's unit has 6 GB, and it needs a little itself. */
export const WORKER_MEMORY_MB = 5632;
/** Processes per trial: enough for npm or pip, not enough for a fork bomb to matter. */
export const PIDS_MAX = 512;
/** Download size cap, before anything runs. */
export const DOWNLOAD_MAX_BYTES = 512 * 1024 ** 2;

// ── Jobs and reports ─────────────────────────────────────────────────────────

export const NETWORK_MODES = ["fetch", "public-web"] as const;
export type NetworkMode = (typeof NETWORK_MODES)[number];

export const JobSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9]{12}$/),
  source: SourceSchema,
  commands: z.array(z.string().min(1).max(2000)).min(1).max(20),
  network: z.enum(NETWORK_MODES),
  limits: LimitsSchema,
  // "page": browse_page's own fixed commands (src/tools/browse.ts), which don't wait behind a trial.
  lane: z.literal("page").optional(),
  created_at: z.number().int(),
});
export type Job = z.infer<typeof JobSchema>;

const Request = z.object({
  at: z.number(),
  host: z.string().max(300),
  port: z.number().int(),
  method: z.string().max(10),
  ip: z.string().max(60).nullable(),
  allowed: z.boolean(),
  reason: z.string().max(200).nullable(),
  bytes_out: z.number().int(),
  bytes_in: z.number().int(),
});
export type EgressRecord = z.infer<typeof Request>;

export const REPORT_STATUSES = ["passed", "failed", "timeout", "memory_limit", "download_failed", "error"] as const;
export const ReportSchema = z.object({
  id: z.string(),
  status: z.enum(REPORT_STATUSES),
  // Measured by the worker, outside the sandbox.
  source: z.object({ label: z.string(), url: z.string().nullable(), sha256: z.string().nullable(), published_sha256: z.string().nullable(), commit: z.string().nullable(), bytes: z.number().int().nullable() }),
  exit_code: z.number().int().nullable(),
  signal: z.string().nullable(),
  wall_ms: z.number().int(),
  peak_memory_bytes: z.number().int().nullable(),
  oom_kills: z.number().int(),
  requests: z.array(Request).max(2000),
  requests_dropped: z.number().int(),
  started_at: z.number().int(),
  finished_at: z.number().int(),
  error: z.string().max(2000).nullable(),
  // From inside the sandbox: untrusted.
  stdout: z.string().max(70_000),
  stderr: z.string().max(70_000),
  output_truncated: z.boolean(),
  steps: z.array(z.object({ step: z.number().int(), exit_code: z.number().int() })).max(20),
  artifacts: z.array(z.object({ name: z.string(), bytes: z.number().int(), sha256: z.string() })).max(200),
  artifacts_dropped: z.number().int(),
});
export type Report = z.infer<typeof ReportSchema>;

/** Captured output kept per stream; the rest is cut and marked. */
export const OUTPUT_MAX = 64 * 1024;
export const ARTIFACTS_MAX_BYTES = 64 * 1024 ** 2;
export const ARTIFACTS_MAX_FILES = 200;
export const KEEP_DAYS = 30;

// Spool layout under the spool root (owned by root, see docs/research-runner.md):
//   jobs/<id>.json        Mormo writes, the worker reads
//   results/<id>/          the worker writes report.json and artifacts/, Mormo reads
//   state/worker.json      the worker's heartbeat and setup checks
//   work/                  the worker's own scratch (0700); per-job dirs are removed after
export const SPOOL = { jobs: "jobs", results: "results", state: "state", work: "work" } as const;
// Trials are refused once the heartbeat is this old (and the setup script's verify step uses the
// same 180 s), so a worker that's merely slow to beat doesn't block new work.
export const HEARTBEAT_MAX_AGE_MS = 3 * 60_000;
/** How often the worker writes its heartbeat. */
export const HEARTBEAT_EVERY_MS = 15_000;
// Runner status is stricter: four missed beats and the worker is reported as not running. A
// worker started before beats carried a version beat every minute, so it gets the old limit.
export const HEARTBEAT_ALIVE_MS = 4 * HEARTBEAT_EVERY_MS;
/** A job queued this long with no live worker is called out in research_report and research_trial. */
export const QUEUED_STUCK_MS = 2 * 60_000;
/** ...and this long, an alert goes out. */
export const QUEUED_ALERT_MS = 5 * 60_000;

// The worker's systemd unit, as docs/research-runner-setup.sh installs it (a test checks the
// script still says so), so a stuck-runner message can name the exact commands to run.
export const RESEARCH_UNIT = "mormo-research.service";
export const RESEARCH_SETUP = "docs/research-runner-setup.sh";

export const WorkerStateSchema = z.object({
  at: z.number(),
  pid: z.number().int(),
  checks: z.record(z.string(), z.object({ ok: z.boolean(), detail: z.string().max(500) })),
  current: z.string().nullable(),
  // package.json's version plus a hash of the worker's own code, to tell whether it was restarted
  // after a deploy. Optional: a worker from before this field still writes a readable heartbeat.
  version: z.string().max(100).optional(),
});
export type WorkerState = z.infer<typeof WorkerStateSchema>;

// ── Egress policy ────────────────────────────────────────────────────────────

/** Mode "fetch": source hosts and package registries, nothing else. */
export const FETCH_HOSTS = new Set([
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
]);

/** Names that only ever mean this machine or a private network, refused before any lookup. */
const LOCAL_NAME = /(^|\.)(localhost|local|internal|lan|home|arpa|ts\.net)$/i;

export type Verdict = { ok: true } | { ok: false; reason: string };

/** Whether a host name and port may be asked for at all, before resolving it. */
export function hostAllowed(host: string, port: number, mode: NetworkMode): Verdict {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (!h || h.length > 253) return { ok: false, reason: "bad host" };
  if (mode === "fetch") {
    if (port !== 443) return { ok: false, reason: `port ${port} (fetch mode is https only)` };
    if (!FETCH_HOSTS.has(h)) return { ok: false, reason: `${h} isn't on the fetch list` };
    return { ok: true };
  }
  if (port !== 443 && port !== 80) return { ok: false, reason: `port ${port} (only 80 and 443)` };
  if (LOCAL_NAME.test(h)) return { ok: false, reason: `${h} is a local name` };
  const bare = h.replace(/^\[|\]$/g, "");
  if (!isIP(bare) && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h)) return { ok: false, reason: "bad host" };
  return { ok: true };
}

/** An address as one canonical string, so the host's own addresses compare whatever the spelling. */
export function canonicalIp(ip: string): string {
  const s = ip.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (isIP(s) !== 6) return s;
  try {
    return new URL(`http://[${s}]/`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return s;
  }
}

/**
 * Whether a resolved address may be connected to: never loopback, private (RFC 1918),
 * carrier-grade NAT / the tailnet (100.64.0.0/10), link-local and cloud metadata
 * (169.254.0.0/16, fe80::/10), unique-local, multicast, or one of the host's own addresses.
 */
export function addressAllowed(ip: string, hostIps: ReadonlySet<string>): Verdict {
  const c = canonicalIp(ip);
  if (!isIP(c)) return { ok: false, reason: "not an IP address" };
  if (privateAddress(c)) return { ok: false, reason: `${c} is a private, local or reserved address` };
  if (hostIps.has(c)) return { ok: false, reason: `${c} is this host's own address` };
  return { ok: true };
}

// ── Artifacts ────────────────────────────────────────────────────────────────

/** A name an artifact may be stored under: one path segment, plain characters. */
export function artifactName(path: string): string | null {
  const base = path.split("/").filter(Boolean).pop() ?? "";
  const clean = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 100);
  return clean ? clean : null;
}

/**
 * The regular files in a tar stream from the sandbox, flattened to safe names. The stream is
 * hostile: links, devices, directories and anything with a bad header are skipped rather than
 * trusted, and parsing stops at the caps.
 */
export function parseTar(buf: Buffer, maxFiles = ARTIFACTS_MAX_FILES, maxBytes = ARTIFACTS_MAX_BYTES): { files: { name: string; data: Buffer }[]; dropped: number } {
  const files: { name: string; data: Buffer }[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  let total = 0;
  let longName: string | null = null;
  for (let off = 0; off + 512 <= buf.length; ) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const size = parseInt(h.subarray(124, 136).toString("latin1").replace(/\0.*$/s, "").trim() || "0", 8);
    if (!Number.isFinite(size) || size < 0) break;
    const type = String.fromCharCode(h[156]!);
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (data.length < size) break;
    if (type === "L") {
      longName = data.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    const prefix = h.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "");
    const name = longName ?? (prefix ? `${prefix}/` : "") + h.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    longName = null;
    if (type !== "0" && type !== "\0") continue;
    if (/(^|\/)\._/.test(name)) continue; // macOS tar's metadata beside each file, never an artifact
    let safe = artifactName(name);
    if (!safe || files.length >= maxFiles || total + size > maxBytes) {
      if (safe || size) dropped++;
      continue;
    }
    for (let n = 2; seen.has(safe); n++) safe = `${n}-${artifactName(name)}`;
    seen.add(safe);
    total += size;
    files.push({ name: safe, data: Buffer.from(data) });
  }
  return { files, dropped };
}

// ── Build briefs ─────────────────────────────────────────────────────────────

const mb = (n: number | null) => (n === null ? "unknown" : `${Math.round(n / 1024 ** 2)} MB`);

/**
 * A block for a later build brief. The first part is the worker's own measurements; anything
 * the trial printed stays inside an untrusted wrapper, so the build treats it as data too.
 */
export function briefText(job: Job, r: Report, wrap: (source: string, body: string) => string): string {
  const denied = r.requests.filter((q) => !q.allowed);
  const hosts = [...new Set(r.requests.filter((q) => q.allowed).map((q) => q.host))];
  const lines = [
    `Research trial ${r.id} (Mormo's sandbox, docs/research-runner.md): ${r.status}.`,
    `Source: ${r.source.label}${r.source.commit ? ` (commit ${r.source.commit})` : ""}, sha256 ${r.source.sha256 ?? "none"}.`,
    `Network: ${job.network}. Limits: ${job.limits.time_s} s, ${job.limits.memory_mb} MB, ${job.limits.cpus} CPU, ${job.limits.disk_mb} MB disk.`,
    `Exit ${r.exit_code ?? "none"}${r.signal ? ` (${r.signal})` : ""}, ${(r.wall_ms / 1000).toFixed(1)} s, peak memory ${mb(r.peak_memory_bytes)}.`,
    `Outbound: ${r.requests.length - denied.length} allowed, ${denied.length} denied.`,
    "Commands:",
    ...job.commands.map((c, i) => `${i + 1}. ${c}`),
  ];
  // Host names (in public-web mode) and the download URL came from the trial's side too.
  const tail = (s: string, n: number) => (s.length > n ? `[…]\n${s.slice(-n)}` : s);
  const out = `downloaded from: ${r.source.url ?? "nothing"}\nhosts reached: ${hosts.slice(0, 10).join(", ") || "none"}\n\nstdout (end):\n${tail(r.stdout, 1500)}\n\nstderr (end):\n${tail(r.stderr, 1500)}`;
  return `${lines.join("\n")}\n${wrap(`research_trial:${r.id}`, out)}`;
}
