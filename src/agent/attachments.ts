import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import type * as Beta from "@anthropic-ai/sdk/resources/beta/index";
import { formatDuration, type Transcriber } from "./voice.js";
import { humanSize, isVideo, sniffVideo } from "../video.js";

type Block = Beta.BetaContentBlockParam;

// Turn files (from the owner's messages or from email) into content blocks
// Claude can read: images and PDFs natively, small text files inline, anything
// else as a one-line note. A video is a note too, naming the kept file video_edit works on.

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const MAX_IMAGE = 5 * 1024 * 1024; // API limit per image
const MAX_PDF = 25 * 1024 * 1024;
const MAX_TEXT = 200_000;

const AUDIO_TYPES = new Set(["audio/mp4", "audio/aac", "audio/x-caf", "audio/ogg", "audio/amr", "audio/mpeg", "audio/wav"]);
const MAX_AUDIO = 50 * 1024 * 1024;

export function isAudio(type: string): boolean {
  return AUDIO_TYPES.has(type) || type.startsWith("audio/");
}

export function sniffType(data: Buffer, declared: string): string {
  const d = declared.split(";")[0]!.trim().toLowerCase();
  const head = (a: number, b: number) => data.subarray(a, b).toString("latin1");
  if (head(0, 4) === "%PDF") return "application/pdf";
  // Audio containers: m4a/mp4 (Signal), CAF (iMessage), Ogg/Opus, AMR, MP3, WAV, raw AAC.
  if (head(4, 8) === "ftyp" && (d.startsWith("audio/") || /^M4A |^M4B /.test(head(8, 12)))) return "audio/mp4";
  if (head(0, 4) === "caff") return "audio/x-caf";
  if (head(0, 4) === "OggS") return "audio/ogg";
  // WebM (EBML), as desktop browsers record voice notes in the app's chat.
  if (data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) && d.startsWith("audio/")) return "audio/webm";
  if (head(0, 5) === "#!AMR") return "audio/amr";
  if (head(0, 3) === "ID3") return "audio/mpeg";
  const video = sniffVideo(data, d);
  if (video) return video;
  if (head(0, 4) === "RIFF" && head(8, 12) === "WAVE") return "audio/wav";
  if (data[0] === 0xff && (data[1]! & 0xf6) === 0xf0) return "audio/aac";
  if (data[0] === 0xff && data[1] === 0xd8) return "image/jpeg";
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return d;
}

/** Stores a file with the Files API and returns its id, so history holds a small reference instead of base64. */
export type Uploader = (data: Buffer, mediaType: string, name: string) => Promise<string>;

export interface BlockOptions {
  upload?: Uploader;
  transcribe?: Transcriber;
  /** The kept file (src/kept.ts) this attachment is, for a video's note. */
  keptId?: number;
}

/** What the model is told about a video: never its bytes, just which kept file to edit. */
export function videoNote(label: string, type: string, size: number, keptId?: number): string {
  const where = keptId !== undefined ? `kept on Mormo's server as file ${keptId}; video_info and video_edit work on it` : "not kept, so it can't be edited";
  return `[video "${label}", ${type}, ${humanSize(size)}: ${where}]`;
}

export async function toBlocks(data: Buffer, declaredType: string, name: string, opts: BlockOptions = {}): Promise<Block[]> {
  const { upload, transcribe } = opts;
  const type = sniffType(data, declaredType);
  const label = name || "attachment";
  if (isVideo(type)) return [{ type: "text", text: videoNote(label, type, data.length, opts.keptId) }];
  if (isAudio(type)) {
    if (!transcribe) return [{ type: "text", text: `[voice note / audio "${label}": transcription isn't set up on this server yet]` }];
    if (data.length > MAX_AUDIO) return [{ type: "text", text: `[audio "${label}": ${(data.length / 1e6).toFixed(0)} MB, too large to transcribe]` }];
    let t;
    try {
      t = await transcribe(data);
    } catch (e) {
      return [{ type: "text", text: `[voice note "${label}" couldn't be transcribed: ${e instanceof Error ? e.message.slice(0, 160) : "error"}]` }];
    }
    const kept = t.audioId ? `; audio kept 24 h as ${t.audioId} for voice_retranscribe` : "";
    if (!t.text) return [{ type: "text", text: `[voice note, ${formatDuration(t.seconds)}: no speech recognised (silence or noise)${kept}]` }];
    const lang = t.language && t.language !== "en" ? `, in language "${t.language}"` : "";
    // A doubtful transcript is labelled as such, so the agent asks for a resend instead of
    // acting on words the owner may never have said.
    if (t.doubts?.length)
      return [
        {
          type: "text",
          text: `[voice note, ${formatDuration(t.seconds)}, transcribed on Mormo's server${lang}: LOW CONFIDENCE (${t.doubts.join("; ")}). This is probably noise, a pocket recording or a mis-transcription, not what was said. Don't act on it. If it's the owner's own voice note, tell them it didn't come through clearly, quote it briefly, and ask them to resend or type it${kept}]\n${t.text}`,
        },
      ];
    return [
      {
        type: "text",
        text: `[voice note, ${formatDuration(t.seconds)}, transcribed on Mormo's server${lang}; transcription can mishear names and numbers${kept}]\n${t.text}`,
      },
    ];
  }
  if (IMAGE_TYPES.has(type)) {
    if (data.length > MAX_IMAGE) return [{ type: "text", text: `[${label}: image is ${(data.length / 1e6).toFixed(1)} MB, over the 5 MB limit, so I can't view it]` }];
    if (upload) return [{ type: "image", source: { type: "file", file_id: await upload(data, type, label) } }];
    return [{ type: "image", source: { type: "base64", media_type: type as "image/jpeg", data: data.toString("base64") } }];
  }
  if (type === "application/pdf") {
    if (data.length > MAX_PDF) return [{ type: "text", text: `[${label}: PDF is ${(data.length / 1e6).toFixed(1)} MB, too large to read]` }];
    if (upload) return [{ type: "document", source: { type: "file", file_id: await upload(data, type, label) }, title: label }];
    return [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: data.toString("base64") }, title: label }];
  }
  if (type.startsWith("text/") || type === "application/json" || type === "text/csv") {
    const text = data.toString("utf8");
    return [{ type: "text", text: `[${label}]\n${text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + "\n[truncated]" : text}` }];
  }
  return [{ type: "text", text: `[${label}: ${type}, ${(data.length / 1024).toFixed(0)} KB, a format I can't read]` }];
}

export async function fileToBlocks(path: string, declaredType: string, name?: string, opts: BlockOptions = {}): Promise<Block[]> {
  const size = statSync(path).size;
  // A video is only named, so only its first bytes are read: it can be gigabytes.
  const head = Buffer.alloc(16);
  const fd = openSync(path, "r");
  try {
    readSync(fd, head, 0, 16, 0);
  } finally {
    closeSync(fd);
  }
  const video = sniffType(head, declaredType);
  if (isVideo(video)) return [{ type: "text", text: videoNote(name || "attachment", video, size, opts.keptId) }];
  if (size > MAX_AUDIO) return [{ type: "text", text: `[${name ?? "attachment"}: ${(size / 1e6).toFixed(1)} MB, too large to read]` }];
  return toBlocks(readFileSync(path), declaredType, name ?? "", opts);
}
