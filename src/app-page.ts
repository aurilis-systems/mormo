import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import * as ui from "./ui/index.js";
import type { Nav } from "./app-nav.js";
import { fontFaceCss } from "./brief-font.js";
import { DEFAULT_PREFS, type AppPrefs } from "./app-prefs.js";
import { web, webAll } from "./web.js";

// One way to build a page of the owner's app: the shared shell and nav (src/ui, src/app-nav.ts),
// the page's scripts and styles from src/web, and the values its script needs. Scripts run by
// nonce, so nothing else on the page can. Also what makes the app installable on a phone.

export const CHAT_PATH = "/app/chat/";
export const MANIFEST_PATH = "/app/manifest.webmanifest";
export const SW_PATH = "/app/sw.js";

/** The PWA's head tags: installable on the home screen, with the logo the pages server serves. */
export const PWA_HEAD = `<link rel="manifest" href="${MANIFEST_PATH}"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Mormo">`;

// Icons for the composer and thread: plain strokes in the text color, no emoji (the owner's rule).
const svg = (d: string) => `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const ICONS = {
  plus: svg(`<path d="M12 5v14M5 12h14"/>`),
  send: svg(`<path d="M12 19V5M5 12l7-7 7 7"/>`),
  mic: svg(`<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>`),
  x: svg(`<path d="M6 6l12 12M18 6L6 18"/>`),
  photo: svg(`<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10.5" r="1.5"/><path d="M21 16l-5-5-9 8"/>`),
  camera: svg(`<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>`),
  file: svg(`<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>`),
};

export interface AppPageOpts {
  title: string;
  nav: Nav;
  body: string;
  lede?: string;
  footer?: string;
  /** Files in src/web, after client.js, helpers.js and lib.js, in order. None: a page without a script. */
  scripts?: string[];
  /** More styles from src/web. */
  styles?: string[];
  /** What the scripts read as CFG, on top of the paths and the reader's preferences. */
  cfg?: Record<string, unknown>;
  prefs?: AppPrefs;
}

export interface AppPageOut {
  html: string;
  /** Set when the page has a script: pageHeaders(nonce) lets it run. */
  nonce?: string;
}

/** Where a page's script says how something went. */
export const OUT = `<p id="out" class="meta" role="status"></p>`;

export function appPage(o: AppPageOpts): AppPageOut {
  const nonce = o.scripts ? randomBytes(16).toString("base64") : undefined;
  const cfg = { api: CHAT_PATH, sw: SW_PATH, inbox: "/app/inbox", icons: ICONS, prefs: o.prefs ?? DEFAULT_PREFS, ...o.cfg };
  // "<" escaped, so no value can close the script.
  const script = nonce ? `<script nonce="${nonce}">const CFG=${JSON.stringify(cfg).replace(/</g, "\\u003c")};\n${webAll(["client.js", "helpers.js", "lib.js", ...o.scripts!])}</script>` : "";
  const html = ui.page({ title: `${o.title} · Mormo`, h1: o.title, nav: o.nav, lede: o.lede, body: o.body + script, footer: o.footer, head: PWA_HEAD, css: fontFaceCss() + webAll(o.styles ?? []) });
  return { html, ...(nonce ? { nonce } : {}) };
}

/**
 * A script page's CSP: this nonce only, plus the service worker and manifest. Images, audio and
 * fonts come from this origin only; blob: is the composer's own previews of what is about to be
 * sent and the voice note just recorded, made on the page from local files.
 */
export function pageHeaders(nonce: string): Record<string, string> {
  return {
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; img-src data: blob: 'self'; media-src blob: 'self'; font-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    "Cache-Control": "no-store",
  };
}

/** A state-changing request from the app's own page: exact Origin, JSON body, not cross-site. */
export function sameOrigin(req: IncomingMessage, origin: string): boolean {
  const site = req.headers["sec-fetch-site"];
  return req.headers.origin === origin && /^application\/json\b/i.test(req.headers["content-type"] ?? "") && (site === undefined || site === "same-origin");
}

/** The same for a plain form on a script-free page: a browser says where it came from in Sec-Fetch-Site, or in Origin when it's older. */
export function sameSite(req: IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined) return site === "same-origin";
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false; // "null" and anything else unreadable
  }
}

/** The web app manifest. Named colors: hex belongs to src/ui alone. */
export const MANIFEST = JSON.stringify({
  name: "Mormo",
  short_name: "Mormo",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "white",
  theme_color: "white",
  icons: [
    { src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
    { src: "/favicon.svg", sizes: "any", type: "image/svg+xml" },
  ],
});

/** The manifest and the service worker, served without a session (neither holds anything private). */
export function pwaFile(path: string): { type: string; body: string; headers?: Record<string, string> } | undefined {
  if (path === MANIFEST_PATH) return { type: "application/manifest+json", body: MANIFEST };
  if (path === SW_PATH)
    return {
      type: "text/javascript; charset=utf-8",
      body: web("sw.js"),
      // Its scope is the whole app, from "/"; its own fetches stay on this origin.
      headers: { "Service-Worker-Allowed": "/", "Content-Security-Policy": "default-src 'none'; connect-src 'self'; img-src 'self'" },
    };
  return undefined;
}
