import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { log } from "./log.js";
import { publicFetch } from "./net.js";
import { safeHref } from "./sanitize.js";
import { partsIn } from "./time.js";
import * as ui from "./ui/index.js";

// NASA's Astronomy Picture of the Day, public at public-mormo.pasiphae.io/apod/<n> (n days ago,
// 0..365, or a date YYYY-MM-DD; /apod is today). docs/apod.md has the host step.
//
// It's the one server-side thing on the public host, so it is its own small server, not a route
// on the pages server: the pages server trusts loopback peers (that's how Caddy reaches it on the
// tailnet side), so pointing a public proxy at it would open every private route. This one
// listens on loopback only, serves nothing but /apod, and reads nothing of Mormo's: no db, vault
// or config beyond its own key. Everything on the page comes from NASA and is escaped.
//
// Images are proxied through /apod/img/<date>.<ext> rather than hot-linked: the public host's CSP
// allows images from 'self' only, and it keeps visitors' addresses away from NASA. Only images on
// apod.nasa.gov are fetched, so a page's url can't point the proxy anywhere else.
//
// Rendering is behind ApodRenderer (renderApodPage by default) so a later headless-browser step
// (an og image, /apod/<n>.pdf) can take the same HTML without touching the route.

export const FIRST_DATE = "1995-06-16";
export const MAX_DAYS = 365;
const API = "https://api.nasa.gov/planetary/apod";
const SITE = "https://apod.nasa.gov/apod/";
const IMAGE_HOSTS = new Set(["apod.nasa.gov"]);
const DAY = 86_400_000;
const HOUR = 3_600_000;
// DEMO_KEY allows 30 calls an hour per address; a real key 1000. A crawler walking every date
// since 1995 would otherwise spend it all, so past this, only cached days are served.
const UPSTREAM_PER_HOUR = 60;
const MAX_ENTRIES = 600;
const MAX_IMAGES = 12;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export interface ApodData {
  date: string;
  title: string;
  explanation: string;
  media_type: "image" | "video" | "other";
  url?: string;
  hdurl?: string;
  copyright?: string;
}

export interface ApodView {
  data: ApodData;
  /** Same-origin image source, when the image can be proxied. */
  imageSrc?: string;
  prev?: string;
  next?: string;
}

/** Page generation, swappable: a headless-browser step later takes this HTML as its input. */
export type ApodRenderer = (v: ApodView) => string;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Today's APOD date: NASA posts on US Eastern time, so its "today" turns over at midnight there. */
export function apodToday(now: number): string {
  const p = partsIn(now, "America/New_York");
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** YYYY-MM-DD plus some days (negative for earlier), on the calendar. */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);

export interface Day {
  date: string;
  /** Days ago, when asked for as /apod/<n>; links then stay in that form. */
  n?: number;
}

/**
 * The day a path asks for, or undefined for a 404. "" and "/" are today; "/<n>" is n days ago
 * (0..365, plain digits); "/YYYY-MM-DD" is a real calendar date. Either way it must fall between
 * the first APOD and today. A trailing slash is allowed.
 */
export function parseDay(rest: string, today: string): Day | undefined {
  const s = rest.replace(/\/$/, "");
  if (s === "") return { date: today, n: 0 };
  let day: Day;
  if (/^\/\d{1,3}$/.test(s)) {
    const n = Number(s.slice(1));
    if (n > MAX_DAYS) return undefined;
    day = { date: addDays(today, -n), n };
  } else if (/^\/\d{4}-\d{2}-\d{2}$/.test(s)) {
    const date = s.slice(1);
    // Date.parse rolls 2025-02-30 over to March; the round trip catches it.
    if (Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || addDays(date, 0) !== date) return undefined;
    day = { date };
  } else return undefined;
  return day.date < FIRST_DATE || day.date > today ? undefined : day;
}

/** The link to a day, in the form the reader used, or undefined when it's out of range. */
function dayHref(from: Day, delta: number, today: string): string | undefined {
  const date = addDays(from.date, delta);
  if (date < FIRST_DATE || date > today) return undefined;
  if (from.n !== undefined) {
    const n = from.n - delta;
    if (n >= 0 && n <= MAX_DAYS) return n === 0 ? "/apod" : `/apod/${n}`;
  }
  return `/apod/${date}`;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const str = (v: unknown, n: number): string | undefined => (typeof v === "string" && v.trim() ? clip(v.trim(), n) : undefined);

/** The API's JSON, checked field by field: NASA's text is untrusted and only ever used as text. */
export function fromApi(j: unknown, date: string): ApodData {
  const o = (j ?? {}) as Record<string, unknown>;
  const title = str(o.title, 300);
  if (!title || o.date !== date) throw new Error("unexpected API response");
  const mt = o.media_type === "image" || o.media_type === "video" ? o.media_type : "other";
  return { date, title, explanation: str(o.explanation, 10_000) ?? "", media_type: mt, url: str(o.url, 2000), hdurl: str(o.hdurl, 2000), copyright: str(o.copyright, 300) };
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
/** HTML to plain text: tags dropped, entities decoded, spaces collapsed. The result is escaped again on render. */
function text(html: string): string {
  return html
    // Block tags separate words; inline ones (a, b, i) sit inside them ("<b>hills</b>.").
    .replace(/<\/?(?:br|p|div|center|li|tr|td|h\d)\b[^>]*>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? m;
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : "";
    })
    .replace(/\s+/g, " ")
    .trim();
}

/** The day's page on apod.nasa.gov, for when the API is down. Its layout has been stable since 1995. */
export function fromSite(html: string, date: string): ApodData {
  const abs = (u: string | undefined) => {
    if (!u) return undefined;
    try {
      return new URL(text(u), SITE).href;
    } catch {
      return undefined;
    }
  };
  // The title is the first bold text after the image block's </center>.
  const end = /<\/center>/i.exec(html);
  const afterImage = end ? html.slice(end.index + end[0].length) : html;
  const title = str(text(/<b>([\s\S]*?)<\/b>/i.exec(afterImage)?.[1] ?? ""), 300);
  if (!title) throw new Error("no title on apod.nasa.gov page");
  const video = /<iframe[^>]*\ssrc=["']([^"']+)["']/i.exec(html)?.[1] ?? /<source[^>]*\ssrc=["']([^"']+)["']/i.exec(html)?.[1];
  const img = /<img[^>]*\ssrc=["']([^"']+)["']/i.exec(html)?.[1];
  const hd = /<a[^>]*\shref=["'](image\/[^"']+)["']/i.exec(html)?.[1];
  const credit = /Copyright:\s*<\/b>([\s\S]*?)<\/center>/i.exec(html)?.[1];
  const explanation = /<b>\s*Explanation:\s*<\/b>([\s\S]*?)(?:<p>\s*<center>|<\/p>\s*<center>|$)/i.exec(html)?.[1] ?? "";
  return {
    date,
    title,
    explanation: clip(text(explanation), 10_000),
    media_type: video ? "video" : img ? "image" : "other",
    url: abs(video ?? img),
    hdurl: video ? undefined : abs(hd),
    copyright: credit ? str(text(credit), 300) : undefined,
  };
}

/** An image URL the proxy may fetch, or undefined. */
export function proxiable(url: string | undefined): URL | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && IMAGE_HOSTS.has(u.hostname) && !u.username && !u.password && !u.port ? u : undefined;
  } catch {
    return undefined;
  }
}

const IMAGE_EXT: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };
const imageExt = (u: URL) => {
  const e = u.pathname.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXT[e] ? (e === "jpeg" ? "jpg" : e) : undefined;
};

export function renderApodPage(v: ApodView): string {
  const d = v.data;
  const e = ui.esc;
  const link = (u: string | undefined, label: string) => {
    const h = u && safeHref(u);
    return h && /^https?:/i.test(h) ? `<a href="${e(h)}" rel="noreferrer">${e(label)}</a>` : "";
  };
  let media = "";
  if (d.media_type === "image" && v.imageSrc) {
    const img = `<img src="${e(v.imageSrc)}" alt="${e(d.title)}">`;
    const full = link(d.hdurl ?? d.url, "full size");
    media = `<p>${img}</p>${full ? `<p class="meta">${full}</p>` : ""}`;
  } else if (d.media_type === "video") {
    // Linked, not embedded: the public host's CSP allows no frames.
    media = `<p>${link(d.url, "Watch the video") || "Video (no link given)"}</p>`;
  } else {
    media = `<p>${link(d.hdurl ?? d.url, "Open today's media") || "No image for this day."}</p>`;
  }
  const credit = d.copyright ? `<p class="meta">Credit: ${e(d.copyright.replace(/\s+/g, " "))}</p>` : "";
  const nav = ui.links([
    ...(v.prev ? [{ label: "← previous day", href: v.prev }] : []),
    ...(v.next ? [{ label: "next day →", href: v.next }] : []),
  ]);
  return ui.page({
    title: d.title,
    top: "",
    lede: `<span class="mono">${e(d.date)}</span> · NASA Astronomy Picture of the Day`,
    body: `${media}<p>${e(d.explanation)}</p>${credit}`,
    footer: ui.footer([nav, link(`${SITE}ap${d.date.slice(2).replaceAll("-", "")}.html`, "on apod.nasa.gov")]),
  });
}

interface Entry {
  data?: ApodData;
  /** NASA said there's no APOD that day. */
  missing?: boolean;
  at: number;
}

export class NotFound extends Error {}

/** NASA's APOD by date, cached: today's for an hour, other days for a day; stale when NASA is down. */
export class ApodSource {
  private cache = new Map<string, Entry>();
  private inflight = new Map<string, Promise<ApodData>>();
  private calls: number[] = [];

  constructor(
    private key: () => string = () => "DEMO_KEY",
    private fetchFn: Fetch = (u, i) => publicFetch(u, i),
    private now: () => number = Date.now,
  ) {}

  get(date: string): Promise<ApodData> {
    const e = this.cache.get(date);
    const ttl = date === apodToday(this.now()) ? HOUR : DAY;
    if (e && this.now() - e.at < ttl) {
      if (e.missing) return Promise.reject(new NotFound(date));
      return Promise.resolve(e.data!);
    }
    // One upstream call per date at a time, however many visitors arrive together.
    let p = this.inflight.get(date);
    if (!p) {
      p = this.refresh(date, e).finally(() => this.inflight.delete(date));
      this.inflight.set(date, p);
    }
    return p;
  }

  private async refresh(date: string, stale: Entry | undefined): Promise<ApodData> {
    try {
      const data = await this.load(date);
      this.put(date, { data, at: this.now() });
      return data;
    } catch (err) {
      if (err instanceof NotFound) {
        this.put(date, { missing: true, at: this.now() });
        throw err;
      }
      if (stale?.data) {
        log.warn("apod: NASA unavailable, serving the cached copy", { date, error: String(err) });
        return stale.data;
      }
      throw err;
    }
  }

  private put(date: string, e: Entry): void {
    this.cache.delete(date);
    this.cache.set(date, e);
    // Oldest-inserted first; enough to hold the whole 0..365 window and some dates besides.
    while (this.cache.size > MAX_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
  }

  /** Spends one call from the hourly budget, or throws when it's used up. */
  private spend(): void {
    const t = this.now();
    this.calls = this.calls.filter((c) => t - c < HOUR);
    if (this.calls.length >= UPSTREAM_PER_HOUR) throw new Error("upstream budget spent for this hour");
    this.calls.push(t);
  }

  private async load(date: string): Promise<ApodData> {
    this.spend();
    let apiErr: unknown;
    try {
      const r = await this.fetchFn(`${API}?api_key=${encodeURIComponent(this.key())}&date=${date}`, { signal: AbortSignal.timeout(10_000) });
      if (r.ok) return fromApi(await r.json(), date);
      apiErr = new Error(`api.nasa.gov ${r.status}`);
    } catch (e) {
      apiErr = e;
    }
    // The API answers 400 for a day with no APOD as well as for real trouble, so the site decides.
    const r = await this.fetchFn(`${SITE}ap${date.slice(2).replaceAll("-", "")}.html`, { signal: AbortSignal.timeout(10_000) });
    if (r.status === 404) throw new NotFound(date);
    if (!r.ok) throw new Error(`${String(apiErr)}; apod.nasa.gov ${r.status}`);
    return fromSite(await r.text(), date);
  }

  private images = new Map<string, { type: string; body: Buffer }>();

  /** The day's image bytes, through the proxy's allowlist and size cap. */
  async image(date: string): Promise<{ type: string; body: Buffer }> {
    const hit = this.images.get(date);
    if (hit) return hit;
    const d = await this.get(date);
    const u = d.media_type === "image" ? proxiable(d.url) : undefined;
    if (!u) throw new NotFound(date);
    const r = await this.fetchFn(u.href, { signal: AbortSignal.timeout(20_000) });
    const type = (r.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!r.ok || !Object.values(IMAGE_EXT).includes(type)) throw new Error(`image fetch: ${r.status} ${type}`);
    if (Number(r.headers.get("content-length") ?? 0) > MAX_IMAGE_BYTES) throw new Error("image too large");
    const body = Buffer.from(await r.arrayBuffer());
    if (body.length > MAX_IMAGE_BYTES) throw new Error("image too large");
    const img = { type, body };
    this.images.set(date, img);
    while (this.images.size > MAX_IMAGES) this.images.delete(this.images.keys().next().value!);
    return img;
  }
}

export interface ApodResponse {
  status: number;
  headers: Record<string, string>;
  body: string | Buffer;
}

// Same-origin images only, no scripts, frames or forms. Caddy adds its own policy on the public
// host; this one stands if the page is reached any other way.
const CSP = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const BASE = { "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
const plain = (status: number, msg: string): ApodResponse => ({ status, headers: { ...BASE, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" }, body: `${msg}\n` });

/** The /apod routes, apart from HTTP so tests can call them directly. */
export class ApodSite {
  constructor(
    readonly source: ApodSource,
    private render: ApodRenderer = renderApodPage,
    private now: () => number = Date.now,
  ) {}

  async handle(pathname: string): Promise<ApodResponse> {
    if (pathname !== "/apod" && !pathname.startsWith("/apod/")) return plain(404, "not found");
    const today = apodToday(this.now());
    const rest = pathname.slice(5);
    const im = /^\/img\/(\d{4}-\d{2}-\d{2})\.(jpg|png|gif|webp)$/.exec(rest);
    if (im) {
      const day = parseDay(`/${im[1]}`, today);
      if (!day) return plain(404, "not found");
      try {
        const img = await this.source.image(day.date);
        return { status: 200, headers: { ...BASE, "Content-Type": img.type, "Cache-Control": "public, max-age=86400" }, body: img.body };
      } catch (e) {
        return e instanceof NotFound ? plain(404, "not found") : plain(502, "image unavailable");
      }
    }
    const day = parseDay(rest, today);
    if (!day) return plain(404, "not found");
    let data: ApodData;
    try {
      data = await this.source.get(day.date);
    } catch (e) {
      if (e instanceof NotFound) return plain(404, "not found");
      log.warn("apod: NASA unavailable", { date: day.date, error: String(e) });
      return plain(502, "NASA's Astronomy Picture of the Day is unavailable right now. Try again shortly.");
    }
    const u = data.media_type === "image" ? proxiable(data.url) : undefined;
    const ext = u && imageExt(u);
    const html = this.render({
      data,
      imageSrc: ext ? `/apod/img/${day.date}.${ext}` : undefined,
      prev: dayHref(day, -1, today),
      next: dayHref(day, 1, today),
    });
    // "/apod/3" means a different day tomorrow, so it's cached briefly; a dated page holds.
    const maxAge = day.n === undefined && day.date !== today ? 86400 : 300;
    return { status: 200, headers: { ...BASE, "Content-Type": "text/html; charset=utf-8", "Cache-Control": `public, max-age=${maxAge}` }, body: html };
  }
}

/** The loopback listener Caddy proxies /apod* to on the public host. */
export class ApodServer {
  private server: Server | undefined;
  constructor(private site: ApodSite, private host: string, private port: number) {}

  start(): Promise<void> {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { ...BASE, Allow: "GET, HEAD" }).end();
        return;
      }
      let pathname: string;
      try {
        pathname = new URL(req.url ?? "/", "http://x").pathname;
      } catch {
        res.writeHead(400, BASE).end();
        return;
      }
      this.site
        .handle(pathname)
        .then((r) => res.writeHead(r.status, r.headers).end(req.method === "HEAD" ? undefined : r.body))
        .catch((e) => {
          log.error("apod: route failed", { error: String(e) });
          if (!res.headersSent) res.writeHead(500, BASE).end();
        });
    });
    this.server = server;
    return new Promise((resolve) => {
      server.on("error", (e) => {
        log.error("apod: server error", { error: String(e) });
        resolve();
      });
      server.listen(this.port, this.host, () => {
        log.info("apod: listening", { host: this.host, port: this.port });
        resolve();
      });
    });
  }

  address(): number | undefined {
    const a = this.server?.address();
    return a && typeof a === "object" ? a.port : undefined;
  }

  stop(): void {
    this.server?.close();
    this.server = undefined;
  }
}
