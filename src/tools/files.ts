import { z } from "zod";
import { label, type KeptFile } from "../kept.js";
import { formatTime } from "../time.js";
import { defineTool, ownerDirected, type ToolCtx, type ToolDef } from "./types.js";

// The photos and PDFs the owner has sent, kept on this host (src/kept.ts).

const kept = (ctx: ToolCtx) => {
  if (!ctx.kept) throw new Error("this server doesn't keep files");
  return ctx.kept;
};
const line = (f: KeptFile, ctx: ToolCtx) => `${label(f)}, sent ${formatTime(f.at, ctx.cfg.timezone)}${f.note ? `, with "${f.note}"` : ""}`;

const fileList = defineTool({
  name: "file_list",
  description:
    "List the photos and PDFs the owner has sent, which are kept on Mormo's server until they're deleted: id, name, type, size, when, and what the owner wrote with each. Newest first; query matches the name or that text. It doesn't show what's in them.",
  input: z.object({ query: z.string().max(200).optional(), limit: z.number().int().min(1).max(100).default(20) }),
  readsPrivateData: true,
  async run(i, ctx) {
    return kept(ctx).list(i.query, i.limit).map((f) => ({ id: f.id, name: label(f), type: f.type, kb: Math.ceil(f.size / 1024), sent: formatTime(f.at, ctx.cfg.timezone), with: f.note || undefined }));
  },
});

const fileDelete = defineTool({
  name: "file_delete",
  description:
    "Delete a photo or PDF the owner sent, by its id from file_list, only when the owner asks. If it isn't clear which one they mean, ask. Permanent. Deleted at once when the owner asked for it; from an event, task or mail-woken turn it asks the owner first.",
  input: z.object({ id: z.number().int() }),
  confirm: (i, ctx) => {
    const f = kept(ctx).get(i.id);
    if (!f) throw new Error(`no file ${i.id}`);
    return `Delete for good a file you sent: ${line(f, ctx)}`;
  },
  needsApproval: async (_i, ctx) => !ownerDirected(ctx.turnKind),
  logAuto: true,
  async run(i, ctx) {
    if (!kept(ctx).delete(i.id)) throw new Error(`no file ${i.id}`);
    return {
      deleted: i.id,
      note: "Gone from Mormo's server. Anthropic's copy is deleted once this conversation ends; nightly encrypted backups that hold it expire within 90 days. What was said about it stays in the chat.",
    };
  },
});

export const FILE_TOOLS: ToolDef[] = [fileList, fileDelete];
