import type { IncomingMessage, ServerResponse } from "node:http";
import type { DB } from "./db.js";
import type { AppAuth } from "./app.js";
import { BRIEF_CSP, briefPage, briefTheme, getBrief, listBriefs, setBriefTheme } from "./briefs.js";
import { formatTime } from "./time.js";
import * as ui from "./ui/index.js";
import { BRIEF_THEMES, isBriefTheme, THEME_INFO, type BriefTheme } from "./ui/brief-themes.js";

// The brief design gallery at /briefs/designs, behind the app's login like every app page: one
// page per theme (src/ui/brief-themes.ts), each showing the latest brief, and an index with all
// of them side by side in 390px frames, the width of the owner's phone. "Use this design" sets
// the brief theme (briefs.ts), which every brief page, the archive and the portal's copies read.
//
// The form posts to this same path. The session cookie is SameSite=Lax, so another site's form
// arrives without it and gets 401 from requireSession; a Sec-Fetch-Site or Origin from elsewhere
// is refused here too. The setting takes only a theme from the fixed list.

export const DESIGNS_PATH = "/briefs/designs";
const MAX_FORM = 1024;

// The brief CSP, plus what the gallery itself needs: its own form, and frames of its own pages.
const INDEX_CSP = BRIEF_CSP.replace("form-action 'none'", "form-action 'self'").replace("default-src 'none';", "default-src 'none'; frame-src 'self';");
const PAGE_CSP = BRIEF_CSP.replace("form-action 'none'", "form-action 'self'").replace("frame-ancestors 'none'", "frame-ancestors 'self'");

function useForm(theme: BriefTheme, current: BriefTheme): string {
  if (theme === current) return `<p class="meta">in use for every brief page</p>`;
  return `<form method="post" action="${DESIGNS_PATH}"><input type="hidden" name="theme" value="${theme}"><button type="submit">Use ${ui.esc(THEME_INFO[theme].name)} for briefs</button></form>`;
}

/** The index: what's in use, then each design with its summary, a link and a phone-width frame. */
export function designsIndex(db: DB): string {
  const current = briefTheme(db);
  const latest = listBriefs(db, { max: 1 })[0];
  const items = BRIEF_THEMES.map(
    (t) =>
      `<section>${ui.heading(THEME_INFO[t].name)}<p>${ui.esc(THEME_INFO[t].summary)}</p><p><a href="${DESIGNS_PATH}/${t}">open ${ui.esc(THEME_INFO[t].name)}</a></p>${useForm(t, current)}` +
      (latest ? `<iframe src="${DESIGNS_PATH}/${t}" title="${ui.esc(THEME_INFO[t].name)} at phone width" width="390" height="760" loading="lazy"></iframe>` : "") +
      `</section>`,
  ).join("\n");
  return ui.page({
    title: "Brief designs",
    top: `<p class="meta"><a href="/">home</a> · briefs · designs</p>`,
    lede: `in use: <b>${ui.esc(THEME_INFO[current].name)}</b>${latest ? ` · showing the latest brief, ${ui.esc(latest.title)}` : ""}`,
    body: latest ? items : ui.empty("No briefs yet: the designs show the latest brief, so publish one first.") + items,
    css: "iframe{display:block;width:100%;max-width:390px;border:1px solid var(--rule);margin:12px 0;background:var(--bg)}",
  });
}

/** One design: the latest brief in that theme, under a line with the way back and the switch. */
export function designPage(db: DB, theme: BriefTheme, tz: string): string | undefined {
  const latest = listBriefs(db, { max: 1 })[0];
  const b = latest && getBrief(db, latest.id);
  if (!b) return undefined;
  const i = BRIEF_THEMES.indexOf(theme);
  const prev = BRIEF_THEMES[(i + BRIEF_THEMES.length - 1) % BRIEF_THEMES.length]!;
  const next = BRIEF_THEMES[(i + 1) % BRIEF_THEMES.length]!;
  const top =
    `<p class="meta"><a href="${DESIGNS_PATH}">← designs</a> · ${ui.esc(THEME_INFO[theme].name)} · ${ui.esc(formatTime(b.created_at, tz))} · ` +
    `<a href="${DESIGNS_PATH}/${prev}">prev</a> · <a href="${DESIGNS_PATH}/${next}">next</a></p>${useForm(theme, briefTheme(db))}`;
  return briefPage(b.title, b.html, DESIGNS_PATH, undefined, theme, top);
}

/** From the same site only: a browser says so in Sec-Fetch-Site, or in Origin when it's older. */
function sameSite(req: IncomingMessage): boolean {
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

async function readForm(req: IncomingMessage): Promise<URLSearchParams | undefined> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_FORM) return undefined;
    chunks.push(c as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/** The gallery's route, under the app's session. Give it to briefsRoute as its designs handler. */
export function designsRoute(auth: Pick<AppAuth, "requireSession">, db: DB, tz: string) {
  const handle = auth.requireSession(async (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>) => {
    const html = (csp: string) => ({ ...headers, "Content-Security-Policy": csp, "X-DNS-Prefetch-Control": "off", "Content-Type": "text/html; charset=utf-8" });
    const path = url.pathname.replace(/\/$/, "");
    if (req.method === "POST" && path === DESIGNS_PATH) {
      const ok = sameSite(req);
      const form = ok ? await readForm(req) : (req.resume(), undefined);
      const theme = form?.get("theme");
      if (!ok || !isBriefTheme(theme)) return void res.writeHead(400, headers).end("bad request\n");
      setBriefTheme(db, theme);
      return void res.writeHead(303, { ...headers, Location: `${DESIGNS_PATH}/${theme}` }).end();
    }
    req.resume();
    if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { ...headers, Allow: "GET, HEAD, POST" }).end();
    if (path === DESIGNS_PATH) return void res.writeHead(200, html(INDEX_CSP)).end(designsIndex(db));
    const one = /^\/briefs\/designs\/([a-z]+)$/.exec(path);
    const page = one && isBriefTheme(one[1]) ? designPage(db, one[1], tz) : undefined;
    if (page) return void res.writeHead(200, html(PAGE_CSP)).end(page);
    res.writeHead(404, headers).end("not found\n");
  });
  return async (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
    await handle(req, res, url, headers);
    return true;
  };
}
