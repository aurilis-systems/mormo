import { createReadStream, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DB } from "./db.js";
import * as ui from "./ui/index.js";
import { label, TRASH_MS, type KeptFile, type KeptFiles } from "./kept.js";
import { byteRange, KEEP_MS, KEEP_OWN_MS, serveHeaders, type ChatUploads, type UploadRow } from "./app-uploads.js";
import { appPage, OUT, type AppPageOut } from "./app-page.js";
import type { Nav } from "./app-nav.js";
import { formatTime } from "./time.js";
import { humanSize } from "./video.js";

// The files page in the library: every photo, PDF and video the owner has sent or Mormo made, kept
// until deleted (src/kept.ts), and the files that are only in the chat for a while: voice notes,
// text files, and others Mormo sent (src/app-uploads.ts). A kept file that is deleted here waits a
// week in Recently deleted and can be put back; a chat file goes at once.

export const FILES_PATH = "/app/library/files";
const PAGE = 40;
const esc = ui.esc;

export interface FilesDeps {
  db: DB;
  kept: KeptFiles;
  uploads: ChatUploads;
  tz: string;
  now?: () => number;
}

const KINDS = { photos: "image/", videos: "video/", pdfs: "application/pdf" } as const;
type Show = keyof typeof KINDS | "chat" | "deleted" | "";

export class FilesPage {
  constructor(private d: FilesDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** Files that live only in the chat for now, newest first. */
  private inChat(max = 200): UploadRow[] {
    const rows = this.d.db.prepare("SELECT * FROM chat_files WHERE gone = 0 AND sent = 1 ORDER BY at DESC LIMIT ?").all(max) as unknown as UploadRow[];
    return rows.filter((r) => !this.d.uploads.isKept(r.id));
  }

  /** The newest few, for the library's front page. */
  latest(max: number): ui.RowItem[] {
    return this.d.kept.list("", max).map((f) => ({ title: esc(label(f)), href: `${FILES_PATH}/kept/${f.id}`, meta: `${esc(humanSize(f.size))} · ${ui.ago(f.at, this.now())}` }));
  }

  private keptRow(f: KeptFile, deleted: boolean): string {
    const href = `${FILES_PATH}/kept/${f.id}`;
    const name = esc(label(f));
    const thumb = f.type.startsWith("image/") && !deleted ? `<a class="thumb" href="${href}"><img src="${href}" alt="" loading="lazy"></a>` : `<span class="thumb">${esc(f.type.split("/")[1]!.slice(0, 4))}</span>`;
    const act = (what: string, text: string, ask = "", cls = "") => `<button type="button" class="lk${cls}" data-do="${what}" data-id="kept/${f.id}"${ask ? ` data-ask="${esc(ask)}"` : ""}>${text}</button>`;
    const when = deleted ? `goes for good ${ui.ago((f.trashed_at ?? 0) + TRASH_MS, this.now())}` : formatTime(f.at, this.d.tz);
    return `<li>${thumb}<div class="fi"><p>${deleted ? name : `<a href="${href}">${name}</a>`}</p><p class="meta">${esc(humanSize(f.size))} · ${esc(when)}</p>${f.note ? `<p class="meta">${esc(f.note)}</p>` : ""}<div class="acts">${
      deleted ? act("restore", "Put back") + act("purge", "Delete for good", `Delete ${label(f)} for good?`, " bad") : `<a class="lk" href="${href}?download=1">Download</a>${act("trash", "Delete")}`
    }</div></div></li>`;
  }

  private chatRow(r: UploadRow): string {
    const href = `${FILES_PATH}/chat/${r.id}`;
    const goes = r.at + (r.own ? KEEP_OWN_MS : KEEP_MS);
    return `<li><span class="thumb">${esc(r.kind)}</span><div class="fi"><p>${r.kind === "video" && !r.own ? esc(r.name) : `<a href="${href}">${esc(r.name)}</a>`}</p><p class="meta">${esc(humanSize(r.size))} · ${r.own ? "from Mormo" : "from you"} · ${esc(formatTime(r.at, this.d.tz))} · goes ${ui.ago(goes, this.now())}</p><div class="acts"><button type="button" class="lk" data-do="drop" data-id="chat/${r.id}" data-ask="${esc(`Delete ${r.name}? This one can't be put back.`)}">Delete</button></div></div></li>`;
  }

  page(sp: URLSearchParams, nav: Nav): AppPageOut {
    const raw = sp.get("show") ?? "";
    const show: Show = Object.hasOwn(KINDS, raw) || raw === "chat" || raw === "deleted" ? (raw as Show) : "";
    const q = (sp.get("q") ?? "").slice(0, 200).trim();
    const deleted = this.d.kept.trashed();
    const chat = this.inChat();
    const all = this.d.kept.list(q, 100_000).filter((f) => !Object.hasOwn(KINDS, show) || f.type.startsWith(KINDS[show as keyof typeof KINDS]));
    const pages = Math.max(1, Math.ceil(all.length / PAGE));
    const page = Math.min(pages, Math.max(1, Number.parseInt(sp.get("page") ?? "1", 10) || 1));
    const href = (o: { show?: string; page?: number }) => {
      const p = new URLSearchParams({ ...((o.show ?? show) ? { show: o.show ?? show } : {}), ...(q && !o.show ? { q } : {}), ...(o.page && o.page > 1 ? { page: String(o.page) } : {}) });
      return `${FILES_PATH}${p.size ? `?${p}` : ""}`;
    };
    const filters = ui.links([
      { label: "all", href: FILES_PATH, current: !show },
      ...Object.keys(KINDS).map((k) => ({ label: k, href: href({ show: k }), current: show === k })),
      { label: `only in the chat (${chat.length})`, href: href({ show: "chat" }), current: show === "chat" },
      { label: `recently deleted (${deleted.length})`, href: href({ show: "deleted" }), current: show === "deleted" },
    ]);
    const list = show === "deleted" ? deleted.map((f) => this.keptRow(f, true)) : show === "chat" ? chat.map((r) => this.chatRow(r)) : all.slice((page - 1) * PAGE, page * PAGE).map((f) => this.keptRow(f, false));
    const used = this.d.kept.bytes();
    const what =
      show === "deleted"
        ? "Each goes for good a week after it was deleted. Put one back and it's in the library again."
        : show === "chat"
          ? "Voice notes and text files you sent go after a day, and files Mormo sent after 30: their words stay in the chat."
          : `${all.length} file${all.length === 1 ? "" : "s"}, kept until you delete them. ${humanSize(used)} in all.`;
    const search = show === "deleted" || show === "chat" ? "" : `<form method="get" action="${FILES_PATH}">${show ? `<input type="hidden" name="show" value="${show}">` : ""}<input type="search" name="q" value="${esc(q)}" placeholder="Search names and what you wrote with them" aria-label="Search files"></form>`;
    return appPage({
      title: "Files",
      nav,
      lede: esc(what),
      body: `<p>${filters}</p>${search}${OUT}${list.length ? `<ul class="files">${list.join("")}</ul>` : ui.empty(q ? "Nothing matches." : "Nothing here.")}`,
      footer: pages > 1 && show !== "chat" && show !== "deleted" ? ui.footer([page > 1 ? `<a href="${esc(href({ page: page - 1 }))}">← newer</a>` : "", `page ${page} of ${pages}`, page < pages ? `<a href="${esc(href({ page: page + 1 }))}">older →</a>` : ""]) : "",
      scripts: ["files.js"],
      styles: ["cards.css", "files.css"],
      cfg: { files: FILES_PATH },
    });
  }

  /** A button's request (same-origin JSON, checked by the caller). */
  act(b: Record<string, unknown>): { status: number; body: { message?: string; error?: string } } {
    const m = /^(kept|chat)\/([0-9a-f]{1,24})$/.exec(typeof b.id === "string" ? b.id : "");
    const done = (ok: boolean, message: string) => (ok ? { status: 200, body: { message } } : { status: 409, body: { error: "that file isn't there any more" } });
    if (!m) return { status: 400, body: { error: "bad file" } };
    if (m[1] === "chat") return b.action === "drop" ? done(this.d.uploads.drop(m[2]!), "Deleted.") : { status: 400, body: { error: "unknown action" } };
    const id = Number(m[2]);
    switch (b.action) {
      case "trash":
        return done(this.d.kept.trash(id, this.now()), "Deleted. It's in Recently deleted for a week.");
      case "restore":
        return done(this.d.kept.restore(id), "Put back.");
      case "purge":
        return done(this.d.kept.delete(id), "Deleted for good. Nightly backups that hold it expire within 90 days.");
      default:
        return { status: 400, body: { error: "unknown action" } };
    }
  }

  /** One file's bytes, streamed, with ranges for players. */
  serve(req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): void {
    const m = /^\/app\/library\/files\/(kept|chat)\/([0-9a-f]{1,24})$/.exec(url.pathname);
    let at: { path: string; row: Pick<UploadRow, "kind" | "type" | "name"> } | undefined;
    if (m?.[1] === "kept") {
      const f = this.d.kept.get(Number(m[2]));
      const path = f && this.d.kept.path(f.id);
      if (f && path) at = { path, row: { kind: f.type.startsWith("image/") ? "image" : f.type.startsWith("video/") ? "video" : "file", type: f.type, name: fileName(f) } };
    } else if (m) {
      const c = this.d.uploads.onDisk(m[2]!);
      if (c) at = c;
    }
    if (!at) return void res.writeHead(404, { ...headers, "Content-Type": "text/plain" }).end("no longer kept\n");
    const h: Record<string, string> = { ...headers, ...serveHeaders(at.row) };
    if (url.searchParams.has("download")) h["Content-Disposition"] = h["Content-Disposition"]!.replace(/^inline/, "attachment");
    streamFile(req, res, at.path, h);
  }
}

/** A name with an extension, for a photo that came without one. */
const fileName = (f: KeptFile): string => {
  const n = label(f);
  return /\.[A-Za-z0-9]{2,5}$/.test(n) ? n : `${n}.${f.type.split("/")[1]!.replace("jpeg", "jpg").replace("quicktime", "mov").replace(/[^a-z0-9]/g, "")}`;
};

/** A file on disk to the owner's page. An explicit length either way: Safari's player won't read a duration from a chunked reply. */
export function streamFile(req: IncomingMessage, res: ServerResponse, path: string, headers: Record<string, string>): void {
  const size = statSync(path).size;
  const range = byteRange(typeof req.headers.range === "string" ? req.headers.range : undefined, size);
  if (range === "bad") return void res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` }).end();
  if (range) res.writeHead(206, { ...headers, "Content-Range": `bytes ${range.start}-${range.end}/${size}`, "Content-Length": String(range.end - range.start + 1) });
  else res.writeHead(200, { ...headers, "Content-Length": String(size) });
  createReadStream(path, range ?? {}).on("error", () => res.destroy()).pipe(res);
}
