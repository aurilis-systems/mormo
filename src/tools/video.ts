import { readFileSync } from "node:fs";
import { z } from "zod";
import { label, type KeptFile } from "../kept.js";
import { VideoError, humanDuration, humanSize, isVideo, type Edit, type JobResult, type VideoJob } from "../video.js";
import { defineTool, type ToolCtx, type ToolDef } from "./types.js";

// video_info, video_edit and video_jobs: ffmpeg on the owner's kept videos (src/video.ts). The
// model picks among fixed operations with numbers; src/video.ts turns them into ffmpeg's arguments.
// A result is a new kept file, sent with send_file or linked with file_publish (kept_ids).

const waitMs = (ctx: ToolCtx) => ctx.video!.waitMs;
/** A job still running sends the owner a progress line this often. */
export const PROGRESS_MS = 10 * 60_000;
/** The most send_file puts in one chat message; Signal refuses attachments over 100 MB. */
export const CHAT_MAX = 90 * 1024 * 1024;

function setup(ctx: ToolCtx) {
  if (!ctx.kept) throw new Error("this server doesn't keep files");
  if (!ctx.video) throw new Error("video editing isn't set up on this server");
  const why = ctx.video.missing();
  if (why) throw new Error(why);
  return { kept: ctx.kept, video: ctx.video };
}

function source(ctx: ToolCtx, id: number): { file: KeptFile; path: string } {
  const { kept } = setup(ctx);
  const file = kept.get(id);
  const path = file && kept.path(id);
  if (!file || !path) throw new Error(`no file ${id}; file_list shows the owner's files`);
  if (!isVideo(file.type)) throw new Error(`file ${id} is ${file.type}, not a video`);
  return { file, path };
}

const videoInfo = defineTool({
  name: "video_info",
  description:
    "What a video the owner sent (or video_edit made) is, by its id from file_list or from the note with the video: length, picture size, frame rate, video and audio codecs and file size. Read on Mormo's server with ffprobe.",
  input: z.object({ id: z.number().int() }),
  readsPrivateData: true,
  async run(i, ctx) {
    const { file, path } = source(ctx, i.id);
    const v = await ctx.video!.probe(path);
    return { id: file.id, name: label(file), duration: humanDuration(v.duration), seconds: Math.round(v.duration * 100) / 100, width: v.width, height: v.height, fps: v.fps, video: v.video, audio: v.audio ?? "none", size: humanSize(v.bytes) };
  },
});

/** The new file's name: the original's, with what was done to it. */
export function outName(original: string, e: Edit): string {
  const base = original.replace(/\.[A-Za-z0-9]{1,5}$/, "") || "video";
  if (e.frame_at !== undefined) return `${base}-frame-${Math.round(e.frame_at * 10) / 10}s.jpg`;
  const parts = [e.speed !== undefined && e.speed !== 1 ? `${e.speed}x` : "", e.start !== undefined || e.end !== undefined ? "trim" : "", e.mute ? "muted" : "", e.max_size ? `${e.max_size}p` : "", e.target_mb ? `${e.target_mb}mb` : ""].filter(Boolean);
  return `${base}-${parts.join("-") || "edited"}.mp4`.slice(-100);
}

const summary = (id: number, name: string, r: JobResult) => ({
  file: id,
  name,
  ...(r.kind === "mp4" ? { duration: humanDuration(r.duration), seconds: Math.round(r.duration * 100) / 100, width: r.width, height: r.height, audio: r.audio } : {}),
  size: humanSize(r.bytes),
  notes: r.notes.length ? r.notes : undefined,
  next: r.bytes <= CHAT_MAX ? `send it with send_file (kept_ids: [${id}]) and/or a private link with file_publish (kept_ids: [${id}]); tell the owner its length and size` : `${humanSize(r.bytes)} is too big for the chat: give a private link with file_publish (kept_ids: [${id}]); tell the owner its length and size`,
});

const videoEdit = defineTool({
  name: "video_edit",
  description:
    "Edit a video the owner sent, by its id from file_list or the note with the video, with ffmpeg on Mormo's server; the result is saved as a new file (the original stays). Operations combine in one call: speed (0.25 to 16; the sound is sped up too, or dropped with drop_audio, and always dropped past 4x), trim (start and/or end, in seconds of the original), mute, max_size (scale down so the short side is at most 2160/1440/1080/720/480/360), target_mb (compress to about that size). The output is always an MP4 (H.264/AAC) that plays on an iPhone, so with no operations it's a plain convert. frame_at instead saves one still of the original as a JPEG (with only max_size). Short jobs answer with the new file; long ones keep running in the background (one at a time), the chat stays free, and Mormo sends the result with a private link when it's done. Then send the result with send_file or file_publish (kept_ids) and say its length and size.",
  input: z.object({
    id: z.number().int(),
    speed: z.number().min(0.25).max(16).optional(),
    drop_audio: z.boolean().optional(),
    start: z.number().min(0).optional().describe("Seconds into the original"),
    end: z.number().positive().optional().describe("Seconds into the original"),
    mute: z.boolean().optional(),
    max_size: z.union([z.literal(2160), z.literal(1440), z.literal(1080), z.literal(720), z.literal(480), z.literal(360)]).optional().describe("Short side in pixels"),
    target_mb: z.number().min(1).max(4000).optional(),
    frame_at: z.number().min(0).optional().describe("Seconds into the original; saves a JPEG instead of a video"),
  }),
  readsPrivateData: true,
  async run(i, ctx) {
    const { file, path } = source(ctx, i.id);
    const { kept, video } = setup(ctx);
    const { id: _id, ...edit } = i;
    const info = await video.probe(path);
    const name = outName(label(file), edit as Edit);
    const save = (r: JobResult) => {
      const id = kept.store(r.path, { type: r.kind === "jpg" ? "image/jpeg" : "video/mp4", name, note: `made by video_edit from file ${file.id}`, at: ctx.now() });
      return { id, r };
    };
    let job: VideoJob<{ id: number; r: JobResult }>;
    try {
      job = video.enqueue(`${label(file)} → ${name}`, path, info, edit as Edit, save);
    } catch (e) {
      if (e instanceof VideoError) throw new Error(e.message);
      throw e;
    }
    const waited = await Promise.race([job.done.then((d) => ({ d }), (e: unknown) => ({ e })), new Promise<undefined>((r) => setTimeout(() => r(undefined), waitMs(ctx)).unref())]);
    if (waited && "d" in waited) return summary(waited.d.id, name, waited.d.r);
    if (waited && "e" in waited) throw waited.e instanceof Error ? waited.e : new Error(String(waited.e));
    backgroundDelivery(ctx, job, name);
    const ahead = video.jobs().filter((j) => j.state === "queued" && j.id < job.id).length;
    return {
      job: job.id,
      state: job.state,
      progress: `${Math.round(job.progress * 100)}%`,
      waiting_behind: ahead || undefined,
      note: "Still working, in the background; the chat is free meanwhile. When it's done Mormo sends the owner the result with its length, size and a private link by itself, so don't call send_file for it now. video_jobs shows progress.",
    };
  },
});

/** A job that outlasted video_edit's wait: progress now and then, then the result, both sent by code. */
function backgroundDelivery(ctx: ToolCtx, job: VideoJob<{ id: number; r: JobResult }>, name: string): void {
  const tick = setInterval(() => {
    if (job.state === "running") void ctx.sendToOwner(`Video edit ${job.id} (${name}): ${Math.round(job.progress * 100)}% done.`, []).catch(() => {});
  }, PROGRESS_MS);
  tick.unref();
  job.done.then(
    async ({ id, r }) => {
      clearInterval(tick);
      const path = ctx.kept!.path(id)!;
      const url = ctx.pages.publishPath(name, path);
      const what = r.kind === "mp4" ? `${humanDuration(r.duration)}, ${humanSize(r.bytes)}` : humanSize(r.bytes);
      const text = `Video edit ${job.id} done: ${name} (${what}${r.notes.length ? `; ${r.notes.join("; ")}` : ""}), saved as file ${id}.\nPrivate link: ${url}`;
      await ctx.sendToOwner(text, r.bytes <= CHAT_MAX ? [{ filename: name, data: readFileSync(path) }] : []);
    },
    async (e: unknown) => {
      clearInterval(tick);
      await ctx.sendToOwner(`Video edit ${job.id} (${name}) failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`, []);
    },
  ).catch(() => {});
}

const videoJobs = defineTool({
  name: "video_jobs",
  description: "The video edits waiting, running (with progress) and recently finished on Mormo's server.",
  input: z.object({}),
  async run(_i, ctx) {
    if (!ctx.video) throw new Error("video editing isn't set up on this server");
    const now = ctx.now();
    return ctx.video.jobs().map((j) => ({ job: j.id, what: j.label, state: j.state, progress: j.state === "running" ? `${Math.round(j.progress * 100)}%` : undefined, running_for: j.state === "running" && j.startedAt ? humanDuration((now - j.startedAt) / 1000) : undefined }));
  },
});

export const VIDEO_TOOLS: ToolDef[] = [videoInfo, videoEdit, videoJobs];
