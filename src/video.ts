import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, statfsSync } from "node:fs";
import { setPriority } from "node:os";
import { join } from "node:path";

// Editing the owner's videos with ffmpeg on this host (docs/tools.md, "Video"). The videos are the
// owner's, but their bytes are still untrusted input to a large C parser, so ffmpeg is run the
// same narrow way every time:
//
// - as a subprocess with an argument list this file builds from checked numbers; no shell, and
//   nothing the model writes becomes a flag or a filter;
// - only after ffprobe (run the same way) says the file is an MP4/QuickTime or Matroska/WebM
//   container with a real video stream; anything else is refused;
// - reading only through the file protocol and only those demuxers, so a container can't make
//   ffmpeg fetch a URL or follow a playlist to some other file (QuickTime data references are off
//   by default and stay off);
// - under rlimits (address space, CPU seconds, largest file written, open files) with a wall clock
//   timeout, at low priority, in its own process group so a timeout kills all of it;
// - inside bubblewrap when this host allows user namespaces: no network, only /usr, the one input
//   read-only and an empty output directory. The live service sets RestrictNamespaces=yes, so
//   there it runs with the rest of these limits only (docs/security.md).
//
// One job runs at a time; the rest wait in order. Each job works in its own temp directory under
// the work dir, removed when it ends whatever happened.

export const VIDEO_TYPES: Record<string, string> = { mp4: "video/mp4", mov: "video/quicktime", m4v: "video/x-m4v", webm: "video/webm" };
export const isVideo = (type: string): boolean => Object.values(VIDEO_TYPES).includes(type.split(";")[0]!.trim().toLowerCase());
/** The extension a video type is stored and named with. */
export const videoExt = (type: string): string => Object.entries(VIDEO_TYPES).find(([, t]) => t === type)?.[0] ?? "mp4";

const EBML = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

/**
 * The video container a file's first bytes say it is, or undefined. HEIC/AVIF photos and M4A
 * audio share the MP4 box format and are told apart by their brand; anything declared as audio is
 * a voice note, not a video.
 */
export function sniffVideo(head: Buffer, declared = ""): string | undefined {
  if (declared.split(";")[0]!.trim().toLowerCase().startsWith("audio/")) return undefined;
  const s = (a: number, b: number) => head.subarray(a, b).toString("latin1");
  if (s(4, 8) === "ftyp") {
    const brand = s(8, 12);
    if (/^(heic|heix|hevc|hevx|heim|heis|mif1|msf1|avif|avis|M4A |M4B |M4P )/.test(brand)) return undefined;
    if (brand === "qt  ") return VIDEO_TYPES.mov;
    if (brand.startsWith("M4V")) return VIDEO_TYPES.m4v;
    return VIDEO_TYPES.mp4;
  }
  if (head.subarray(0, 4).equals(EBML)) return VIDEO_TYPES.webm;
  return undefined;
}

export class VideoError extends Error {}

/** The demuxers ffmpeg and ffprobe may use: MP4/QuickTime and Matroska/WebM, nothing else. */
export const DEMUXERS = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm";
const VIDEO_CODECS = new Set(["h264", "hevc", "vp8", "vp9", "av1", "mpeg4", "prores"]);
/** Above this speed the sound is dropped: past two chained 2x atempo steps it's no longer listenable. */
export const MAX_AUDIO_SPEED = 4;
/** Output frame rate cap when speeding up, so 16x of 30 fps isn't a 480 fps file. */
const MAX_FPS = 60;
const AUDIO_KBPS = 128;
/** Short-side sizes the output can be scaled down to ("720" is 720p, portrait or landscape). */
export const SIZES = [2160, 1440, 1080, 720, 480, 360] as const;
export type Size = (typeof SIZES)[number];

export interface VideoInfo {
  container: "mp4" | "webm";
  /** Seconds. */
  duration: number;
  /** As shown, after the rotation an iPhone records. */
  width: number;
  height: number;
  fps: number;
  video: string;
  audio?: string;
  bytes: number;
}

const codecName = (v: unknown) => (typeof v === "string" && /^[a-z0-9_]{1,32}$/.test(v) ? v : undefined);

/** What ffprobe's JSON says, checked: only numbers and known codec names come out of it, never its tags. */
export function parseProbe(json: string, bytes: number): VideoInfo {
  let p: { format?: { format_name?: string; duration?: string }; streams?: Record<string, unknown>[] };
  try {
    p = JSON.parse(json);
  } catch {
    throw new VideoError("this isn't a video Mormo can read");
  }
  const fmt = p.format?.format_name;
  const container = fmt === "mov,mp4,m4a,3gp,3g2,mj2" ? "mp4" : fmt === "matroska,webm" ? "webm" : undefined;
  if (!container) throw new VideoError("this isn't an MP4, MOV or WebM video");
  const streams = Array.isArray(p.streams) ? p.streams : [];
  const v = streams.find((s) => s.codec_type === "video" && !(s.disposition as { attached_pic?: number } | undefined)?.attached_pic);
  if (!v) throw new VideoError("this file has no video in it");
  const video = codecName(v.codec_name);
  if (!video || !VIDEO_CODECS.has(video)) throw new VideoError(`its video is in a format Mormo doesn't edit (${video ?? "unknown"}); H.264, HEVC, VP8, VP9, AV1 and ProRes work`);
  let width = Number(v.width), height = Number(v.height);
  if (!(width > 0 && height > 0 && width <= 8192 && height <= 8192)) throw new VideoError("its picture size is missing or too large");
  const sides = Array.isArray(v.side_data_list) ? (v.side_data_list as { rotation?: number }[]) : [];
  const rotation = Number(sides.find((d) => typeof d.rotation === "number")?.rotation ?? (v.tags as { rotate?: string } | undefined)?.rotate ?? 0);
  if (Math.abs(rotation) % 180 === 90) [width, height] = [height, width];
  const duration = Number(p.format?.duration ?? v.duration);
  if (!(duration > 0 && duration <= 6 * 3600)) throw new VideoError("its length is missing or over 6 hours");
  const rate = (r: unknown) => {
    const [n, d] = String(r ?? "").split("/").map(Number);
    return n! > 0 && d! > 0 ? n! / d! : 0;
  };
  const fps = Math.min(rate(v.avg_frame_rate) || rate(v.r_frame_rate) || 30, 1000);
  const a = streams.find((s) => s.codec_type === "audio");
  return { container, duration, width, height, fps: Math.round(fps * 100) / 100, video, audio: a ? (codecName(a.codec_name) ?? "unknown") : undefined, bytes };
}

/** The edits video_edit can make; several combine in one pass. */
export interface Edit {
  /** 0.25 to 16. */
  speed?: number;
  drop_audio?: boolean;
  /** Seconds into the original. */
  start?: number;
  end?: number;
  mute?: boolean;
  /** Scale down so the short side is at most this. */
  max_size?: Size;
  /** Compress to about this many MB. */
  target_mb?: number;
  /** A still at this second of the original, as JPEG, instead of a video. */
  frame_at?: number;
}

export interface Plan {
  args: string[];
  kind: "mp4" | "jpg";
  /** Seconds of output expected, for progress; 0 for a frame. */
  duration: number;
  audio: "kept" | "dropped" | "muted" | "none";
  notes: string[];
}

/** A number as ffmpeg reads it: no exponent, at most six decimals. */
const num = (x: number) => String(Number(x.toFixed(6)));

/** atempo steps for a speed, each within 0.5 to 2 where it sounds clean: 4 is 2 then 2, 0.25 is 0.5 then 0.5. */
export function atempoChain(speed: number): number[] {
  const out: number[] = [];
  let f = speed;
  while (f > 2) {
    out.push(2);
    f /= 2;
  }
  while (f < 0.5) {
    out.push(0.5);
    f /= 0.5;
  }
  if (Math.abs(f - 1) > 1e-9 || !out.length) out.push(Number(f.toFixed(6)));
  return out.filter((x) => Math.abs(x - 1) > 1e-9);
}

/** Even dimensions with the short side at most `max` (never scaled up). */
export function fitSize(width: number, height: number, max?: number): { width: number; height: number } {
  const short = Math.min(width, height);
  const k = max && short > max ? max / short : 1;
  const even = (n: number) => Math.max(2, Math.round((n * k) / 2) * 2);
  return { width: even(width), height: even(height) };
}

/**
 * The ffmpeg arguments for an edit, all from checked numbers. `input` and `output` are paths as
 * ffmpeg will see them (inside the sandbox when there is one). `capBytes` is the largest output
 * ffmpeg may write, enforced by ffmpeg and by RLIMIT_FSIZE both.
 */
export function buildArgs(e: Edit, info: VideoInfo, input: string, output: string, o: { threads: number; capBytes: number }): Plan {
  const pre = ["-hide_banner", "-nostdin", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-threads", String(o.threads), "-protocol_whitelist", "file", "-format_whitelist", DEMUXERS];
  const tail = ["-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1", "-threads", String(o.threads), "-fs", String(o.capBytes)];
  const notes: string[] = [];

  if (e.frame_at !== undefined) {
    if (e.speed !== undefined || e.start !== undefined || e.end !== undefined || e.target_mb !== undefined || e.mute || e.drop_audio)
      throw new VideoError("a frame takes only a time and optionally max_size; make it from the original or from an edited copy");
    if (e.frame_at < 0 || e.frame_at >= info.duration) throw new VideoError(`frame_at must be within the video (0 to ${num(info.duration)} s)`);
    const s = fitSize(info.width, info.height, e.max_size);
    const args = [...pre, "-ss", num(e.frame_at), "-i", input, "-map", "0:v:0", "-frames:v", "1", "-vf", `scale=${s.width}:${s.height}`, "-q:v", "2", "-an", ...tail, "-f", "image2", "-update", "1", "-y", output];
    return { args, kind: "jpg", duration: 0, audio: "none", notes };
  }

  const speed = e.speed ?? 1;
  if (!(speed >= 0.25 && speed <= 16)) throw new VideoError("speed must be from 0.25 to 16");
  const start = e.start ?? 0;
  const end = Math.min(e.end ?? info.duration, info.duration);
  if (start < 0 || start >= info.duration) throw new VideoError(`start must be within the video (0 to ${num(info.duration)} s)`);
  if (end <= start) throw new VideoError("end must be after start");
  const outDuration = (end - start) / speed;

  let audio: Plan["audio"] = info.audio ? "kept" : "none";
  if (audio === "kept" && e.mute) audio = "muted";
  else if (audio === "kept" && e.drop_audio) audio = "dropped";
  else if (audio === "kept" && speed > MAX_AUDIO_SPEED) {
    audio = "dropped";
    notes.push(`sound dropped: past ${MAX_AUDIO_SPEED}x sped-up audio isn't listenable`);
  }

  let maxSize = e.max_size;
  let rate: string[] = ["-crf", "23"];
  if (e.target_mb !== undefined) {
    const audioKbps = audio === "kept" ? AUDIO_KBPS : 0;
    // 5% for the container, so the result lands at or a little under the target.
    const kbps = Math.floor((e.target_mb * 1024 * 1024 * 8 * 0.95) / outDuration / 1000) - audioKbps;
    if (kbps < 150) {
      const min = Math.ceil(((150 + audioKbps) * 1000 * outDuration) / (8 * 0.95 * 1024 * 1024));
      throw new VideoError(`${num(e.target_mb)} MB is too small for ${num(Math.round(outDuration))} s of video; ask for at least ${min} MB, or trim it`);
    }
    // A low bitrate looks better at a smaller size than as blocky full resolution.
    if (maxSize === undefined) maxSize = kbps < 800 ? 480 : kbps < 2000 ? 720 : kbps < 5000 ? 1080 : undefined;
    rate = ["-b:v", `${kbps}k`, "-maxrate", `${Math.round(kbps * 1.5)}k`, "-bufsize", `${kbps * 2}k`];
    notes.push(`aimed at about ${num(e.target_mb)} MB`);
  }

  const vf: string[] = [];
  if (speed !== 1) vf.push(`setpts=PTS/${num(speed)}`);
  if (speed > 1 && info.fps * speed > MAX_FPS) vf.push(`fps=${MAX_FPS}`);
  const s = fitSize(info.width, info.height, maxSize);
  if (s.width !== info.width || s.height !== info.height) vf.push(`scale=${s.width}:${s.height}`);

  const seek = [...(start > 0 ? ["-ss", num(start)] : []), ...(end < info.duration ? ["-t", num(end - start)] : [])];
  const args = [...pre, ...seek, "-i", input, "-map", "0:v:0"];
  if (audio === "kept") args.push("-map", "0:a:0");
  if (vf.length) args.push("-vf", vf.join(","));
  args.push("-c:v", "libx264", "-preset", "veryfast", ...rate, "-profile:v", "high", "-pix_fmt", "yuv420p");
  if (audio === "kept") {
    if (speed !== 1) args.push("-af", atempoChain(speed).map((f) => `atempo=${num(f)}`).join(","));
    args.push("-c:a", "aac", "-b:a", `${AUDIO_KBPS}k`, "-ac", "2");
  } else args.push("-an");
  args.push("-movflags", "+faststart", ...tail, "-f", "mp4", "-y", output);
  return { args, kind: "mp4", duration: outDuration, audio, notes };
}

/** A human size: "820 KB", "12.3 MB", "1.42 GB". */
export function humanSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

/** A human length: "0:07", "12:30", "1:02:03". */
export function humanDuration(seconds: number): string {
  const t = Math.round(seconds);
  const [h, m, s] = [Math.floor(t / 3600), Math.floor((t % 3600) / 60), t % 60];
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

// ── Running it ───────────────────────────────────────────────────────────────

export interface VideoOptions {
  ffmpeg?: string;
  ffprobe?: string;
  /** Each job's temp directory goes here; on the same filesystem as the kept files, so a result moves rather than copies. */
  workDir: string;
  /** Wall clock per job: 30 minutes. */
  timeoutMs?: number;
  /** Address space per process. */
  memoryMb?: number;
  /** Largest output, also kept under the free space. */
  diskMb?: number;
  threads?: number;
  /** "auto" uses bubblewrap when it works here; "rlimit" never does (tests, and hosts without it). */
  sandbox?: "auto" | "rlimit";
  /** How long video_edit waits for a job before answering and letting it finish in the background: 20 s. */
  waitMs?: number;
}

export interface JobResult {
  path: string;
  kind: "mp4" | "jpg";
  bytes: number;
  duration: number;
  width?: number;
  height?: number;
  audio: Plan["audio"];
  notes: string[];
}

export interface VideoJob<T = unknown> {
  id: number;
  label: string;
  state: "queued" | "running" | "done" | "failed";
  /** 0 to 1 while running. */
  progress: number;
  startedAt?: number;
  /** Resolves with what `save` returned, once the output is saved and the temp directory is gone. */
  done: Promise<T>;
}

interface RunOpts {
  /** Real path of the one file ffmpeg reads. */
  input: string;
  /** Real path of the directory it may write to. */
  outDir: string;
  timeoutMs: number;
  capBytes: number;
  onStdout?: (chunk: string) => void;
  maxStdout?: number;
}

export class Video {
  readonly ffmpeg: string;
  readonly ffprobe: string;
  readonly timeoutMs: number;
  readonly waitMs: number;
  private memory: number;
  private disk: number;
  private threads: number;
  private bwrap: boolean | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  private next = 1;
  private list: VideoJob[] = [];

  constructor(private o: VideoOptions) {
    this.ffmpeg = o.ffmpeg ?? "/usr/bin/ffmpeg";
    this.ffprobe = o.ffprobe ?? "/usr/bin/ffprobe";
    this.timeoutMs = o.timeoutMs ?? 30 * 60_000;
    this.waitMs = o.waitMs ?? 20_000;
    this.memory = (o.memoryMb ?? 4096) * 1024 * 1024;
    this.disk = (o.diskMb ?? 8192) * 1024 * 1024;
    this.threads = o.threads ?? 2;
    if (o.sandbox === "rlimit") this.bwrap = false;
    mkdirSync(o.workDir, { recursive: true, mode: 0o700 });
    // Jobs that a restart cut short.
    for (const d of readdirSync(o.workDir)) if (d.startsWith("job-")) rmSync(join(o.workDir, d), { recursive: true, force: true });
  }

  /** Why video editing can't run here, in words for the owner; undefined when it can. */
  missing(): string | undefined {
    const gone = [this.ffmpeg, this.ffprobe].filter((b) => !existsSync(b));
    if (gone.length) return `ffmpeg isn't installed on Mormo's server (${gone.join(", ")} missing); install it with: sudo apt install ffmpeg (docs/setup.md)`;
    return undefined;
  }

  /** What a file is, by ffprobe; throws a VideoError for anything that isn't a video Mormo edits. */
  async probe(path: string): Promise<VideoInfo> {
    const why = this.missing();
    if (why) throw new VideoError(why);
    const bytes = statSync(path).size;
    let out = "";
    const args = ["-v", "error", "-protocol_whitelist", "file", "-format_whitelist", DEMUXERS, "-print_format", "json", "-show_format", "-show_streams", this.useBwrap() ? "/in/input" : path];
    const tmp = mkdtempSync(join(this.o.workDir, "job-probe-"));
    try {
      await this.run(this.ffprobe, args, { input: path, outDir: tmp, timeoutMs: 60_000, capBytes: 1024 * 1024, onStdout: (c) => (out += c), maxStdout: 2 * 1024 * 1024 });
    } catch (e) {
      if (e instanceof VideoError && /took longer/.test(e.message)) throw e;
      throw new VideoError("this isn't a video Mormo can read (MP4, MOV, M4V or WebM)");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    return parseProbe(out, bytes);
  }

  /** Jobs waiting or running, oldest first, plus the last few finished. */
  jobs(): VideoJob[] {
    return this.list.slice();
  }

  /**
   * Queue an edit of `input` (already probed as `info`). When ffmpeg is done the output is probed
   * too, then handed to `save` (which must move or copy it: the temp directory goes right after).
   */
  enqueue<T>(label: string, input: string, info: VideoInfo, edit: Edit, save: (r: JobResult) => T): VideoJob<T> {
    // Checked now, so a bad edit is refused at once instead of after the queue.
    buildArgs(edit, info, "in", "out", { threads: this.threads, capBytes: 1 });
    const job: VideoJob<T> = { id: this.next++, label, state: "queued", progress: 0, done: undefined as unknown as Promise<T> };
    job.done = this.tail.then(() => this.work(job, input, info, edit, save));
    this.tail = job.done.catch(() => {});
    this.list.push(job);
    void job.done.then(
      () => (job.state = "done"),
      () => (job.state = "failed"),
    ).finally(() => {
      // Keep the last five finished, for video_jobs.
      const finished = this.list.filter((j) => j.state === "done" || j.state === "failed");
      for (const j of finished.slice(0, Math.max(0, finished.length - 5))) this.list.splice(this.list.indexOf(j), 1);
    });
    return job;
  }

  private async work<T>(job: VideoJob, input: string, info: VideoInfo, edit: Edit, save: (r: JobResult) => T): Promise<T> {
    job.state = "running";
    job.startedAt = Date.now();
    const dir = mkdtempSync(join(this.o.workDir, `job-${job.id}-`));
    try {
      const free = (() => {
        const s = statfsSync(dir);
        return Number(s.bavail) * Number(s.bsize);
      })();
      // Half a GB stays free for everything else on the host.
      const capBytes = Math.min(this.disk, free - 512 * 1024 * 1024);
      if (capBytes < 50 * 1024 * 1024) throw new VideoError("not enough free disk space on Mormo's server for the result");
      const plan = buildArgs(edit, info, "in", "out", { threads: this.threads, capBytes });
      const name = `out.${plan.kind}`;
      const sandboxed = this.useBwrap();
      const args = buildArgs(edit, info, sandboxed ? `/in/input` : input, sandboxed ? `/out/${name}` : join(dir, name), { threads: this.threads, capBytes }).args;
      let buf = "";
      await this.run(this.ffmpeg, args, {
        input,
        outDir: dir,
        timeoutMs: this.timeoutMs,
        capBytes,
        onStdout: (c) => {
          buf += c;
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          for (const l of lines) {
            const m = /^out_time_us=(\d+)/.exec(l);
            if (m && plan.duration > 0) job.progress = Math.min(1, Number(m[1]) / 1e6 / plan.duration);
          }
        },
      });
      const path = join(dir, name);
      if (!existsSync(path) || !statSync(path).size) throw new VideoError("ffmpeg finished without writing anything");
      const result: JobResult = { path, kind: plan.kind, bytes: statSync(path).size, duration: plan.duration, audio: plan.audio, notes: plan.notes };
      if (plan.kind === "mp4") {
        const out = await this.probe(path);
        Object.assign(result, { duration: out.duration, width: out.width, height: out.height });
      }
      job.progress = 1;
      return save(result);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** bubblewrap works here (user namespaces allowed, binaries under /usr)? Probed once. */
  useBwrap(): boolean {
    if (this.bwrap === undefined) {
      const probe = spawnSync("bwrap", [...this.bwrapBase(), "--", "/bin/true"], { timeout: 10_000 });
      this.bwrap = probe.status === 0 && this.ffmpeg.startsWith("/usr/") && this.ffprobe.startsWith("/usr/");
    }
    return this.bwrap;
  }

  private bwrapBase(): string[] {
    const a = ["--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--cap-drop", "ALL"];
    a.push("--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64");
    for (const p of ["/etc/alternatives", "/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d"]) a.push("--ro-bind-try", p, p);
    a.push("--proc", "/proc", "--dev", "/dev", "--size", String(64 * 1024 * 1024), "--tmpfs", "/tmp", "--setenv", "PATH", "/usr/bin");
    return a;
  }

  /** One sandboxed run; rejects with a VideoError on a timeout or a non-zero exit. */
  private run(bin: string, args: string[], r: RunOpts): Promise<void> {
    const limits = [`--as=${this.memory}`, `--cpu=${Math.ceil((r.timeoutMs / 1000) * (this.threads + 1))}`, `--fsize=${r.capBytes}`, "--nofile=256", "--core=0"];
    const argv = this.useBwrap()
      ? ["bwrap", ...this.bwrapBase(), "--ro-bind", r.input, "/in/input", "--bind", r.outDir, "/out", "--chdir", "/out", "--", "/usr/bin/prlimit", ...limits, "--", bin, ...args]
      : ["prlimit", ...limits, "--", bin, ...args];
    return new Promise<void>((resolve, reject) => {
      const p = spawn(argv[0]!, argv.slice(1), { cwd: r.outDir, stdio: ["ignore", "pipe", "pipe"], detached: true, env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } });
      try {
        if (p.pid) setPriority(p.pid, 10);
      } catch {
        /* lower priority is a courtesy */
      }
      let err = "";
      let seen = 0;
      let timedOut = false;
      const kill = () => {
        try {
          process.kill(-p.pid!, "SIGKILL");
        } catch {
          /* already gone */
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, r.timeoutMs);
      p.stdout!.setEncoding("utf8").on("data", (c: string) => {
        seen += c.length;
        if (r.maxStdout && seen > r.maxStdout) return kill();
        r.onStdout?.(c);
      });
      p.stderr!.setEncoding("utf8").on("data", (c: string) => (err = (err + c).slice(-2000)));
      p.on("error", (e) => {
        clearTimeout(timer);
        reject(new VideoError(`couldn't start ffmpeg: ${e.message}`));
      });
      p.on("close", (code) => {
        clearTimeout(timer);
        if (timedOut) return reject(new VideoError(`the edit took longer than ${Math.round(r.timeoutMs / 60_000) || 1} minutes and was stopped`));
        if (code === 0) return resolve();
        // ffmpeg's own words, cut short; they name the file's problem, not the owner's data.
        const last = err.trim().split("\n").pop()?.slice(0, 200) ?? "";
        reject(new VideoError(`ffmpeg failed${last ? `: ${last}` : ` (exit ${code})`}`));
      });
    });
  }
}
