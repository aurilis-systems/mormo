import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Config } from "./config.js";

// Mormo's sites: static, interactive things (games, toys, demos) that Caddy serves straight
// from disk. Mormo's process never serves them, and nothing on these hosts runs server-side.
//
//   preview  preview-mormo.pasiphae.io  bound to ganymede's tailnet IP: the owner tries it first
//   public   public-mormo.pasiphae.io   behind Cloudflare (443 only accepts Cloudflare's ranges)
//
// Both are separate origins from mormo.pasiphae.io (the dash, private pages, vault links),
// so a site's scripts get no same-origin access to any of that. Caddy sends a strict CSP on
// both: scripts, styles, images, media and fetches only from the site's own host, no frames,
// forms or plugins, so a page can't fetch() other tailnet services or load from elsewhere.
// CSP can't stop a page navigating away (location, links, window.open) with data in the URL,
// so what goes on a site is gated instead: site_publish needs approval when private data is in
// the conversation, and site_go_public always does.
//
// On disk: <dir>/{preview,public}/<name>/…, group caddy and group-readable, so Caddy (its own
// user) can read the sites and nothing else of Mormo's. The group comes from the setgid
// directories setup-sites.sh makes (new entries inherit it); Mormo itself never sets that
// bit, which its unit's RestrictSUIDSGID forbids.
// A publish is written to <dir>/.staging (outside both web roots) and swapped in with
// renames, so visitors never see half a site.

export type Where = "preview" | "public";

export const SITE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
// One optional folder level ("sprites/bat.png"), plain names only: no dotfiles, no "..".
export const SITE_PATH = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}\/)?[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;

const TYPES = new Set([
  "html", "css", "js", "mjs", "json", "txt", "md", "xml", "webmanifest",
  "png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "ico",
  "mp3", "ogg", "wav", "m4a", "mp4", "webm",
  "woff", "woff2", "ttf", "otf", "wasm",
]);
const MAX_FILES = 300;
const MAX_BYTES = 100 * 1024 * 1024;

export interface SiteFile {
  path: string;
  data: Buffer;
}

export class Sites {
  readonly dir: string;
  constructor(private s: NonNullable<Config["sites"]>) {
    this.dir = s.dir;
    for (const d of [this.dir, join(this.dir, ".staging"), join(this.dir, "preview"), join(this.dir, "public")]) {
      if (!existsSync(d)) throw new Error(`${d} is missing; run scripts/setup-sites.sh on the host`);
    }
    // Anything left in staging is from a publish that crashed midway.
    for (const e of readdirSync(join(this.dir, ".staging"))) rmSync(join(this.dir, ".staging", e), { recursive: true, force: true });
  }

  url(where: Where, name: string): string {
    return `${(where === "preview" ? this.s.preview_url : this.s.public_url).replace(/\/$/, "")}/${name}/`;
  }

  /** Validates a site's files; throws with a reason the model can act on. */
  static check(files: SiteFile[]): void {
    if (!files.length) throw new Error("no files");
    if (files.length > MAX_FILES) throw new Error(`more than ${MAX_FILES} files`);
    const seen = new Set<string>();
    let total = 0;
    for (const f of files) {
      if (!SITE_PATH.test(f.path)) throw new Error(`bad path "${f.path}": plain names, at most one folder deep (e.g. index.html, sprites/bat.png)`);
      const ext = f.path.split(".").pop()!.toLowerCase();
      if (!f.path.includes(".") || !TYPES.has(ext)) throw new Error(`"${f.path}": file type not allowed (allowed: ${[...TYPES].join(", ")})`);
      if (seen.has(f.path.toLowerCase())) throw new Error(`"${f.path}" given twice`);
      seen.add(f.path.toLowerCase());
      total += f.data.length;
    }
    if (total > MAX_BYTES) throw new Error("site is over 100 MB");
    if (!seen.has("index.html")) throw new Error("a site needs an index.html at its top level");
  }

  /** Write (or replace) a site on the preview host. */
  publishPreview(name: string, files: SiteFile[]): { url: string; files: number; bytes: number } {
    this.name(name);
    Sites.check(files);
    const stage = this.stage(name);
    try {
      for (const f of files) {
        const p = join(stage, f.path);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, f.data);
      }
      this.swapIn(stage, "preview", name);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
    return { url: this.url("preview", name), files: files.length, bytes: files.reduce((n, f) => n + f.data.length, 0) };
  }

  /** Copy exactly what's on the preview host to the public host (replacing any public version). */
  promote(name: string, expectHash?: string): { url: string } {
    this.name(name);
    const src = join(this.dir, "preview", name);
    if (!existsSync(src)) throw new Error(`no preview of "${name}"; publish it with site_publish first`);
    if (expectHash && this.describe("preview", name).hash !== expectHash) {
      throw new Error("the preview changed after the owner approved it; nothing went public. Ask again so they can approve the current version.");
    }
    const stage = this.stage(name);
    try {
      // A plain copy (not cpSync), so nothing carries the source's mode bits over.
      const copy = (from: string, to: string) => {
        for (const e of readdirSync(from, { withFileTypes: true })) {
          if (e.isDirectory()) {
            mkdirSync(join(to, e.name));
            copy(join(from, e.name), join(to, e.name));
          } else if (e.isFile()) writeFileSync(join(to, e.name), readFileSync(join(from, e.name)));
        }
      };
      copy(src, stage);
      this.swapIn(stage, "public", name);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
    return { url: this.url("public", name) };
  }

  delete(where: Where, name: string): boolean {
    this.name(name);
    const p = join(this.dir, where, name);
    if (!existsSync(p)) return false;
    // Rename out of the web root first, so it disappears at once even if removal is slow.
    const gone = join(this.dir, ".staging", `del-${name}-${randomBytes(4).toString("hex")}`);
    renameSync(p, gone);
    rmSync(gone, { recursive: true, force: true });
    return true;
  }

  /** Files, size and a content hash (pins what the owner approved). */
  describe(where: Where, name: string): { files: { path: string; bytes: number }[]; bytes: number; hash: string; updated: number } {
    const root = join(this.dir, where, name);
    const files: { path: string; bytes: number }[] = [];
    const h = createHash("sha256");
    let updated = 0;
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.isFile()) {
          const data = readFileSync(p);
          const rel = relative(root, p);
          files.push({ path: rel, bytes: data.length });
          h.update(rel).update("\0").update(createHash("sha256").update(data).digest());
          updated = Math.max(updated, statSync(p).mtimeMs);
        }
      }
    };
    walk(root);
    return { files, bytes: files.reduce((n, f) => n + f.bytes, 0), hash: h.digest("hex").slice(0, 16), updated };
  }

  list(): { name: string; preview?: string; public?: string; public_matches_preview?: boolean; updated: number }[] {
    const names = (w: Where) => readdirSync(join(this.dir, w)).filter((n) => SITE_NAME.test(n));
    const all = new Set([...names("preview"), ...names("public")]);
    return [...all].sort().map((name) => {
      const pre = existsSync(join(this.dir, "preview", name)) ? this.describe("preview", name) : undefined;
      const pub = existsSync(join(this.dir, "public", name)) ? this.describe("public", name) : undefined;
      return {
        name,
        ...(pre && { preview: this.url("preview", name) }),
        ...(pub && { public: this.url("public", name) }),
        ...(pre && pub && { public_matches_preview: pre.hash === pub.hash }),
        updated: Math.max(pre?.updated ?? 0, pub?.updated ?? 0),
      };
    });
  }

  private name(name: string): void {
    if (!SITE_NAME.test(name)) throw new Error("site names are lowercase letters, digits and dashes (1-40), e.g. pink-bat");
  }

  private stage(name: string): string {
    const d = join(this.dir, ".staging", `${name}-${randomBytes(6).toString("hex")}`);
    mkdirSync(d);
    return d;
  }

  private swapIn(stage: string, where: Where, name: string): void {
    swapIn(this.dir, stage, where, name);
  }
}

/**
 * Make a tree staged under <dir>/.staging readable by Caddy (Mormo runs with umask 077, so what
 * it creates is 0700/0600 until fixed here, and Caddy answers 403; the group is inherited from
 * .staging), then swap it in with renames. Everything Mormo puts in a web root goes through this.
 */
export function swapIn(dir: string, stage: string, where: Where, name: string): void {
  const fix = (d: string) => {
    chmodSync(d, 0o750);
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) fix(p);
      else chmodSync(p, 0o640);
    }
  };
  fix(stage);
  const target = join(dir, where, name);
  const old = join(dir, ".staging", `old-${name}-${randomBytes(4).toString("hex")}`);
  const had = existsSync(target);
  if (had) renameSync(target, old);
  try {
    renameSync(stage, target);
  } catch (e) {
    if (had) renameSync(old, target);
    throw e;
  }
  if (had) rmSync(old, { recursive: true, force: true });
}
