import { readFileSync, statSync } from "node:fs";
import type * as Beta from "@anthropic-ai/sdk/resources/beta/index";

type Block = Beta.BetaContentBlockParam;

// Turn files (from the owner's messages or from email) into content blocks
// Claude can read: images and PDFs natively, small text files inline, anything
// else as a one-line note.

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const MAX_IMAGE = 5 * 1024 * 1024; // API limit per image
const MAX_PDF = 25 * 1024 * 1024;
const MAX_TEXT = 200_000;

export function sniffType(data: Buffer, declared: string): string {
  if (data.subarray(0, 4).toString("latin1") === "%PDF") return "application/pdf";
  if (data[0] === 0xff && data[1] === 0xd8) return "image/jpeg";
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return declared.split(";")[0]!.trim().toLowerCase();
}

/** Stores a file with the Files API and returns its id, so history holds a small reference instead of base64. */
export type Uploader = (data: Buffer, mediaType: string, name: string) => Promise<string>;

export async function toBlocks(data: Buffer, declaredType: string, name: string, upload?: Uploader): Promise<Block[]> {
  const type = sniffType(data, declaredType);
  const label = name || "attachment";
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

export async function fileToBlocks(path: string, declaredType: string, name?: string, upload?: Uploader): Promise<Block[]> {
  const size = statSync(path).size;
  if (size > MAX_PDF) return [{ type: "text", text: `[${name ?? "attachment"}: ${(size / 1e6).toFixed(1)} MB, too large to read]` }];
  return toBlocks(readFileSync(path), declaredType, name ?? "", upload);
}
