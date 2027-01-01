import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { copyFileSync, createReadStream, mkdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { byteRange } from "./app-uploads.js";
import { join } from "node:path";
import { BlockList, isIP } from "node:net";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { marked } from "marked";
import type { Config } from "./config.js";
import { log } from "./log.js";
import { TAILNET } from "./net.js";
import type { Vault } from "./vault.js";
import { safeHref } from "./sanitize.js";
import { iconLinks, loadIcons, type Icon } from "./icons.js";
import { escapeHtml } from "./ui/esc.js";
import * as ui from "./ui/index.js";
import { fontFaceCss } from "./brief-font.js";
import { withPdfExport } from "./pdf-export.js";

// Generated pages, served only on the tailnet address. Each page lives at an
// unguessable slug, and a strict CSP blocks scripts, so even an email quoted
// into a page can't run code in the owner's browser.

// No remote images: an image URL can carry data out (a tracking pixel) when the page is opened.
// img-src 'self': galleries show files Mormo published on this same tailnet-only host.
// font-src 'self': the app's labels and numbers use Berkeley Mono from /briefs/font/ (src/brief-font.ts).
const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data: 'self'; media-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** File types served from /f/ and what they're served as; anything else downloads. */
export const FILE_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  pdf: "application/pdf", csv: "text/csv; charset=utf-8", txt: "text/plain; charset=utf-8", md: "text/plain; charset=utf-8", json: "application/json",
  mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", mp4: "video/mp4", mov: "video/quicktime", m4v: "video/x-m4v", webm: "video/webm", zip: "application/zip",
};
export const safeFileName = (n: string) => n.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(-100) || "file";
const ext = (n: string) => n.split(".").pop()?.toLowerCase() ?? "";

export { escapeHtml };

/** Markdown to an HTML fragment. Raw HTML in the markdown is escaped, not passed through. */
export function renderMarkdown(markdown: string): string {
  const renderer = new marked.Renderer();
  renderer.html = ({ text }) => escapeHtml(text);
  // Render images as links instead: the CSP would block them anyway, and a link is honest about where it goes.
  // Link targets are allowlisted (http, https, mailto, tel, relative): a javascript: or data:
  // link from a quoted email renders as plain text. The CSP would stop the script; this
  // keeps the page honest if the CSP ever changes.
  renderer.image = ({ href, text }) => {
    const label = `[image: ${escapeHtml(text || href || "")}]`;
    const safe = safeHref(href ?? "");
    return safe === undefined ? label : `<a href="${escapeHtml(safe)}" rel="noreferrer">${label}</a>`;
  };
  const link = marked.Renderer.prototype.link;
  renderer.link = function (token) {
    return safeHref(token.href) === undefined ? this.parser.parseInline(token.tokens) : link.call(this, token);
  };
  // In the shared stylesheet's scroll box (.tw), so a wide table scrolls there on a phone instead
  // of widening the page.
  const table = marked.Renderer.prototype.table;
  renderer.table = function (token) {
    return `<div class="tw">${table.call(this, token)}</div>`;
  };
  return marked.parse(markdown, { renderer, async: false }) as string;
}

// Heading text compared loosely: formatting, case, spacing, curly quotes and trailing
// punctuation differ between a title typed into a tool call and the doc's own heading.
const headingKey = (s: string) =>
  s
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s.,:;!?…-]+$/, "")
    .toLowerCase();

/**
 * The markdown without its leading H1 or H2 when that heading repeats the title: the page
 * template already shows the title as its own H1, so the reader would see it twice. A
 * different first heading is kept.
 */
export function dropTitleHeading(title: string, markdown: string): string {
  const lines = markdown.split("\n");
  let i = 0;
  while (i < lines.length && lines[i]!.trim() === "") i++;
  const line = lines[i];
  if (line === undefined) return markdown;
  let text: string | undefined;
  let end = i + 1;
  const atx = /^ {0,3}#{1,2}(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*\r?$/.exec(line);
  if (atx) text = atx[1] ?? "";
  // Setext: a text line underlined with = (H1) or - (H2).
  else if (/^ {0,3}(=+|-+)[ \t]*\r?$/.test(lines[i + 1] ?? "") && !/^ {0,3}([-*+>#]|\d+[.)])/.test(line)) {
    text = line;
    end = i + 2;
  }
  if (text === undefined || headingKey(text) === "" || headingKey(text) !== headingKey(title)) return markdown;
  return lines.slice(end).join("\n");
}

/**
 * Render markdown to a standalone page. Raw HTML in the markdown is escaped, not passed through.
 * A leading heading that repeats the title is dropped (dropTitleHeading); the source is unchanged.
 * Icons are linked from `iconBase`: "/" on the tailnet (served below); public pages pass where
 * Share uploaded them, and get no icon links without one.
 */
export function renderPage(title: string, markdown: string, opts: { public?: boolean; iconBase?: string; nav?: ui.PageOpts["nav"]; back?: { href: string; label: string } } = {}): string {
  return wrapPage(title, renderMarkdown(dropTitleHeading(title, markdown)), opts);
}

/** As renderPage, for a page whose HTML the caller built, with everything untrusted in it escaped. */
export function wrapPage(title: string, body: string, opts: Parameters<typeof renderPage>[2] & { css?: string } = {}): string {
  // Public copies can't rely on our server's headers, so the policy rides in the page itself.
  // 'self' is for the favicons Share uploads next to the page; markdown images render as links.
  const extraHead = opts.public
    ? `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: 'self'; base-uri 'none'; form-action 'none'">`
    : "";
  const iconBase = opts.iconBase ?? (opts.public ? undefined : "/");
  const icons = iconBase ? iconLinks(escapeHtml(iconBase)) : "";
  // The shared shell and stylesheet (docs/style-guide.md), with no "mormo" line on top: the same
  // markdown goes out on public share pages, where "/" isn't Mormo's home.
  // A page of the owner's opened in the app gets its nav, and a way back to the list it came from.
  if (opts.nav) return ui.page({ title: `${title} · Mormo`, h1: title, nav: opts.nav, lede: opts.back ? `<a href="${escapeHtml(opts.back.href)}">← ${escapeHtml(opts.back.label)}</a>` : undefined, head: icons, css: fontFaceCss() + (opts.css ?? ""), body });
  return ui.page({ title, top: "", lede: new Date().toISOString().slice(0, 10), head: `${extraHead}${icons}`, css: opts.css, body });
}

/**
 * Whether a proxy passed this request on for someone off the private network. Behind the host's own
 * reverse proxy every request arrives from a private address, so the peer check alone would let
 * a public name pointed here by mistake serve everything.
 */
export function forwardedFromOutside(req: Pick<IncomingMessage, "headers">): boolean {
  const h = req.headers;
  // Cloudflare adds these to everything it proxies: the request came in from the internet.
  if (h["cf-connecting-ip"] || h["cf-ray"] || h["true-client-ip"]) return true;
  const forwarded = [h["x-forwarded-for"], h["x-real-ip"]].flat().filter((v): v is string => !!v).flatMap((v) => v.split(","));
  return forwarded.some((ip) => !privatePeer(ip.trim()));
}

// The networks private pages answer on: Tailscale's, unless [pages] networks says otherwise. Set once, as Mormo starts.
let networks = blockList(TAILNET);

function blockList(cidrs: readonly string[]): BlockList {
  const list = new BlockList();
  for (const c of cidrs) {
    const [net, bits] = c.split("/") as [string, string];
    list.addSubnet(net, Number(bits), isIP(net) === 6 ? "ipv6" : "ipv4");
  }
  return list;
}

/** Answer on these networks instead. The config has checked that each is a private range (src/net.ts privateNetwork). */
export function servePrivate(cidrs: readonly string[]): void {
  networks = blockList(cidrs);
}

/**
 * Whether an address is on the owner's private network, or this machine itself: the only ones
 * served. Defence in depth on top of binding to the private address.
 */
export function privatePeer(remote: string): boolean {
  const ip = remote.replace(/^::ffff:(?=\d+\.)/, "");
  const kind = isIP(ip);
  return ip === "127.0.0.1" || ip === "::1" || (kind !== 0 && networks.check(ip, kind === 6 ? "ipv6" : "ipv4"));
}

type Route = (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>) => Promise<boolean>;

export class Pages {
  private dir: string;
  private server: Server | undefined;

  private detail?: () => unknown;
  private dashToken?: string;
  private linkKey: Buffer;

  constructor(private cfg: Config, private status: () => unknown, private vault?: Vault, private icons: Map<string, Icon> = loadIcons()) {
    this.dir = join(cfg.home, "pages");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // Vault doc links are signed with this key, so only links Mormo handed out work.
    mkdirSync(join(cfg.home, "secrets"), { recursive: true, mode: 0o700 });
    const keyFile = join(cfg.home, "secrets", "link-key");
    if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    this.linkKey = Buffer.from(readFileSync(keyFile, "utf8").trim(), "hex");
  }

  /** A file on a private, unguessable tailnet link (kept 90 days, like pages). */
  publishFile(name: string, data: Buffer): string {
    const slug = randomBytes(16).toString("base64url");
    const safe = safeFileName(name);
    writeFileSync(join(this.dir, `${slug}__${safe}`), data, { mode: 0o600 });
    return `${this.cfg.pages.base_url.replace(/\/$/, "")}/f/${slug}/${encodeURIComponent(safe)}`;
  }

  /** publishFile for a file on disk (a video can be gigabytes): copied, never read in whole. */
  publishPath(name: string, path: string): string {
    const slug = randomBytes(16).toString("base64url");
    const safe = safeFileName(name);
    copyFileSync(path, join(this.dir, `${slug}__${safe}`));
    return `${this.cfg.pages.base_url.replace(/\/$/, "")}/f/${slug}/${encodeURIComponent(safe)}`;
  }

  publish(title: string, markdown: string): string {
    const slug = randomBytes(16).toString("base64url");
    writeFileSync(join(this.dir, `${slug}.html`), renderPage(title, markdown), { mode: 0o600 });
    return `${this.cfg.pages.base_url.replace(/\/$/, "")}/p/${slug}`;
  }

  private sign(rel: string): string {
    return createHmac("sha256", this.linkKey).update(`v:${rel}`).digest("base64url").slice(0, 22);
  }

  /** A link to a vault doc's read-only web view. Only signed links are served. */
  vaultLink(rel: string): string {
    return `${this.cfg.pages.base_url.replace(/\/$/, "")}/v/${rel.split("/").map(encodeURIComponent).join("/")}?k=${this.sign(rel)}`;
  }

  /**
   * A stable private link to a path a route serves (the self-edit review pages at
   * /changes/<id>). Signed like vault links, so only links Mormo handed out work.
   */
  signedLink(path: string): string {
    return `${this.cfg.pages.base_url.replace(/\/$/, "")}${path}?k=${this.signPath(path)}`;
  }

  checkSigned(path: string, k: string | null): boolean {
    const want = Buffer.from(this.signPath(path));
    const got = Buffer.from(k ?? "");
    return got.length === want.length && timingSafeEqual(got, want);
  }

  // Its own prefix: a vault doc's signature never opens a route path, or the other way round.
  private signPath(path: string): string {
    return createHmac("sha256", this.linkKey).update(`p:${path}`).digest("base64url").slice(0, 22);
  }

  private extra = new Map<string, Route>();

  /**
   * Extra routes under a path prefix (pasiphae-dash's signed API at /dash/, the secret store's
   * one-time links at /s/), tried after the peer check and before pages. A "/" route matches
   * the root path only.
   */
  route(prefix: string, handler: Route): void {
    this.extra.set(prefix, handler);
  }

  private guard?: (req: IncomingMessage, url: URL) => boolean;

  /**
   * A check every request passes before any route (the portal's: a second user's session
   * reaches only their pages). Refused requests get a 403.
   */
  restrict(guard: (req: IncomingMessage, url: URL) => boolean): void {
    this.guard = guard;
  }

  /** Richer, token-gated status for pasiphae-dash's Mormo tab. */
  enableDetail(detail: () => unknown, token: string): void {
    this.detail = detail;
    this.dashToken = token;
  }

  start(): void {
    const { listen_host, listen_port } = this.cfg.pages;
    this.server = createServer((req, res) => {
      const okPeer = privatePeer(req.socket.remoteAddress ?? "") && !forwardedFromOutside(req);
      const headers = { "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" };
      if (!okPeer) {
        res.writeHead(403, headers).end();
        return;
      }
      const url = new URL(req.url ?? "/", "http://x");
      if (this.guard && !this.guard(req, url)) {
        req.resume();
        res.writeHead(403, headers).end();
        return;
      }
      // A route for "/" takes only the root itself, not every path.
      const extra = [...this.extra].find(([prefix]) => (prefix === "/" ? url.pathname === "/" : url.pathname.startsWith(prefix)))?.[1];
      if (extra) {
        extra(req, res, url, headers).catch((e) => {
          log.error("pages: route failed", { error: String(e) });
          // Headers already written: close it, or the browser waits for a body that isn't coming.
          if (res.headersSent) res.destroy();
          else res.writeHead(500, headers).end();
        });
        return;
      }
      // The logo, at the root paths browsers and iOS also try on their own. Public files, so they may be cached.
      const icon = this.icons.get(url.pathname.slice(1));
      if (icon) {
        res.writeHead(200, { ...headers, "Content-Type": icon.type, "Cache-Control": "max-age=86400" }).end(icon.body);
        return;
      }
      if (url.pathname === "/healthz") {
        res.writeHead(200, { ...headers, "Content-Type": "text/plain" }).end("ok\n");
        return;
      }
      if (url.pathname === "/status/detail") {
        const want = Buffer.from(`Bearer ${this.dashToken ?? ""}`);
        const got = Buffer.from(req.headers.authorization ?? "");
        if (!this.detail || !this.dashToken || got.length !== want.length || !timingSafeEqual(got, want)) {
          res.writeHead(401, headers).end();
          return;
        }
        res.writeHead(200, { ...headers, "Content-Type": "application/json" }).end(JSON.stringify(this.detail()));
        return;
      }
      // Unsigned, so only whether it's up: accounts, errors and the rest are in /status/detail.
      if (url.pathname === "/status") {
        const { ok, started } = this.status() as { ok?: boolean; started?: number };
        res.writeHead(200, { ...headers, "Content-Type": "application/json" }).end(JSON.stringify({ ok, started }));
        return;
      }
      // Read-only view of vault docs, for the phone. Same tailnet-only peer check as above.
      if (url.pathname.startsWith("/v/") && this.vault) {
        try {
          const rel = decodeURIComponent(url.pathname.slice(3));
          const want = Buffer.from(this.sign(rel));
          const got = Buffer.from(url.searchParams.get("k") ?? "");
          if (got.length !== want.length || !timingSafeEqual(got, want)) throw new Error("unsigned");
          const text = this.vault.read(rel);
          const html = rel.endsWith(".md") ? renderPage(rel, text) : renderPage(rel, "```\n" + text.replaceAll("```", "ʼʼʼ") + "\n```");
          const p = withPdfExport(html, CSP, { kind: "vault", title: rel.split("/").pop()!.replace(/\.[a-z0-9]+$/i, "") });
          res.writeHead(200, { ...headers, "Content-Security-Policy": p.csp, "Content-Type": "text/html; charset=utf-8" }).end(p.html);
        } catch {
          res.writeHead(404, headers).end("not found\n");
        }
        return;
      }
      const fm = /^\/f\/([A-Za-z0-9_-]{22})\/([^/]+)$/.exec(url.pathname);
      if (fm) {
        let safe: string;
        try {
          safe = safeFileName(decodeURIComponent(fm[2]!));
        } catch {
          res.writeHead(400, headers).end();
          return;
        }
        const path = join(this.dir, `${fm[1]}__${safe}`);
        if (!existsSync(path)) {
          res.writeHead(404, headers).end("not found\n");
          return;
        }
        // SVG can carry script: it downloads rather than opening as a page on this origin.
        const type = ext(safe) === "svg" ? undefined : FILE_TYPES[ext(safe)];
        const h = { ...headers, "Content-Type": type ?? "application/octet-stream", "Accept-Ranges": "bytes", ...(type ? {} : { "Content-Disposition": `attachment; filename="${safe}"` }) };
        // Streamed, with byte ranges: Safari plays a video only from ranges, and it can be gigabytes.
        const size = statSync(path).size;
        const range = byteRange(typeof req.headers.range === "string" ? req.headers.range : undefined, size);
        if (range === "bad") {
          res.writeHead(416, { ...h, "Content-Range": `bytes */${size}` }).end();
          return;
        }
        if (range) res.writeHead(206, { ...h, "Content-Range": `bytes ${range.start}-${range.end}/${size}`, "Content-Length": String(range.end - range.start + 1) });
        else res.writeHead(200, { ...h, "Content-Length": String(size) });
        if (req.method === "HEAD") return void res.end();
        createReadStream(path, range ?? {}).on("error", () => res.destroy()).pipe(res);
        return;
      }
      const m = /^\/p\/([A-Za-z0-9_-]{22})$/.exec(url.pathname);
      const file = m && join(this.dir, `${m[1]}.html`);
      if (!file || !existsSync(file)) {
        res.writeHead(404, headers).end("not found\n");
        return;
      }
      res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" }).end(readFileSync(file));
    });
    const server = this.server;
    const listen = () => server.listen(listen_port, listen_host, () => log.info("pages: listening", { host: listen_host, port: listen_port }));
    server.on("error", (e: NodeJS.ErrnoException) => {
      // At boot the tailnet address can be missing for a few seconds after tailscaled
      // starts, and the port can briefly still be held by the previous process. Keep
      // retrying rather than running all day without the dash and pages.
      if ((e.code === "EADDRNOTAVAIL" || e.code === "EADDRINUSE") && !server.listening && this.server === server) {
        log.warn("pages: can't listen yet, retrying in 5s", { host: listen_host, port: listen_port, error: e.code });
        this.retry = setTimeout(listen, 5_000);
        return;
      }
      log.error("pages: server error", { error: String(e) });
    });
    listen();
  }

  private retry?: NodeJS.Timeout;

  stop(): void {
    clearTimeout(this.retry);
    const server = this.server;
    this.server = undefined;
    server?.close();
  }
}
