import { z } from "zod";
import { defineTool, type ToolCtx, type ToolDef } from "./types.js";

function vaultOf(ctx: ToolCtx) {
  if (!ctx.vault) throw new Error("the doc vault isn't set up");
  return ctx.vault;
}

const DocPath = z
  .string()
  .min(1)
  .max(200)
  .describe('Vault-relative path such as "drafts/landlord-letter.md". Folders: drafts/, notes/, research/, briefs/.');

function linksFor(ctx: ToolCtx, path: string) {
  const v = vaultOf(ctx);
  return { ...v.links(path), web: `${ctx.cfg.pages.base_url.replace(/\/$/, "")}/v/${path.split("/").map(encodeURIComponent).join("/")}` };
}

/** Commit the owner's edits before Mormo touches the vault, so history shows who changed what. */
async function snapshotOwnerEdits(ctx: ToolCtx) {
  await vaultOf(ctx).commit("Owner edits (synced from Mac)");
}

const docCreate = defineTool({
  name: "doc_create",
  description:
    "Write a document into the owner's vault: markdown files synced to their Mac, where they can open and edit them. Use for drafts, plans, research write-ups, lists, anything the owner may want to keep or edit. Returns links: `mac` opens it in Zed on the Mac, `web` is a tailnet page for reading on the phone. Refuses to overwrite unless overwrite is true.",
  input: z.object({ path: DocPath, content: z.string().max(1_000_000), overwrite: z.boolean().default(false) }),
  async run(i, ctx) {
    const v = vaultOf(ctx);
    const path = /\.[a-z]+$/i.test(i.path) ? i.path : `${i.path}.md`;
    if (v.exists(path) && !i.overwrite) throw new Error(`${path} already exists; use doc_edit, or overwrite: true`);
    await snapshotOwnerEdits(ctx);
    v.write(path, i.content.endsWith("\n") ? i.content : i.content + "\n");
    await v.commit(`Mormo: ${v.exists(path) && i.overwrite ? "rewrite" : "create"} ${path}`);
    return { path, ...linksFor(ctx, path) };
  },
});

const docRead = defineTool({
  readsPrivateData: true,
  name: "doc_read",
  description:
    "Read a document from the vault. If the owner edited it since Mormo last saved it, the result includes their changes as a diff, so you can see what they changed.",
  input: z.object({ path: DocPath }),
  async run(i, ctx) {
    const v = vaultOf(ctx);
    const content = v.read(i.path);
    const diff = await v.pendingDiff(i.path);
    return { path: i.path, content, owner_changes_since_last_save: diff || null, ...linksFor(ctx, i.path) };
  },
});

const docEdit = defineTool({
  name: "doc_edit",
  description:
    "Change part of a vault document without rewriting it, so the owner's own edits elsewhere in it survive. Replace: give old_text (must match exactly once) and new_text. Append: give only append.",
  input: z.object({
    path: DocPath,
    old_text: z.string().optional(),
    new_text: z.string().optional(),
    append: z.string().optional(),
  }),
  async run(i, ctx) {
    const v = vaultOf(ctx);
    let content = v.read(i.path);
    if (i.append !== undefined) {
      content = content.replace(/\n*$/, "\n") + i.append.replace(/\n*$/, "\n");
    } else {
      if (i.old_text === undefined || i.new_text === undefined) throw new Error("give old_text and new_text, or append");
      const n = content.split(i.old_text).length - 1;
      if (n !== 1) throw new Error(n === 0 ? "old_text not found (read the doc again; the owner may have edited it)" : `old_text matches ${n} places; include more context`);
      content = content.replace(i.old_text, () => i.new_text!);
    }
    await snapshotOwnerEdits(ctx);
    v.write(i.path, content);
    await v.commit(`Mormo: edit ${i.path}`);
    return { path: i.path, ...linksFor(ctx, i.path) };
  },
});

const docList = defineTool({
  readsPrivateData: true,
  name: "doc_list",
  description: "List documents in the vault (or one folder), most recently modified first.",
  input: z.object({ folder: z.string().optional() }),
  async run(i, ctx) {
    return vaultOf(ctx).list(i.folder).slice(0, 200);
  },
});

const docSearch = defineTool({
  readsPrivateData: true,
  name: "doc_search",
  description: "Find text across all vault documents (case-insensitive). Returns matching lines with their paths.",
  input: z.object({ query: z.string().min(2) }),
  async run(i, ctx) {
    return vaultOf(ctx).search(i.query);
  },
});

const docHistory = defineTool({
  name: "doc_history",
  description: "Recent change history of a vault document (who changed it, when). Every version is kept and recoverable.",
  input: z.object({ path: DocPath }),
  async run(i, ctx) {
    return (await vaultOf(ctx).history(i.path)) || "no history yet";
  },
});

export const DOC_TOOLS: ToolDef[] = [docCreate, docRead, docEdit, docList, docSearch, docHistory] as ToolDef[];
