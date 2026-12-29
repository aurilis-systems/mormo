import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { openDb } from "../src/db.js";
import { Pages } from "../src/pages.js";
import { archivePage, BRIEF_CSP, briefPage, briefsRoute, briefTheme, saveBrief, setBriefTheme } from "../src/briefs.js";
import { designsRoute } from "../src/brief-designs.js";
import { findFonts, fontFaceCss, setBriefFonts } from "../src/brief-font.js";
import { BRIEF_THEMES, briefThemeCss, THEME_INFO, THEME_TOKENS, type BriefTheme } from "../src/ui/brief-themes.js";
import { PORTAL_PATHS } from "../src/portal.js";
import { readAsText } from "../src/brief-markup.js";
import { toolByName } from "../src/tools/index.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";
import { V2_BRIEF } from "./brief-fixture.js";

const TZ = "America/New_York";

function setup() {
  const home = mkdtempSync(join(tmpdir(), "mormo-themes-"));
  const db = openDb(home);
  const cfg = { home, timezone: TZ, pages: { base_url: "https://mormo.example" } } as unknown as Config;
  const pages = new Pages(cfg, () => ({}), undefined, new Map());
  // A stand-in for the app's session check: a request with the cookie passes, one without gets the sign-in redirect.
  const auth = {
    requireSession: (h: (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>, user: string) => Promise<void>) =>
      async (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>) =>
        req.headers.cookie === "s=1" ? h(req, res, url, headers, "owner") : void res.writeHead(303, { Location: "/app/login" }).end(),
  };
  const route = briefsRoute(db, pages, TZ, designsRoute(auth as never, db, TZ));
  const call = async (method: string, url: string, o: { cookie?: boolean; body?: string; headers?: Record<string, string> } = {}) => {
    const res = { status: 0, body: "" as string | Buffer, headers: {} as Record<string, string>, writeHead(s: number, h: Record<string, string>) { this.status = s; this.headers = h ?? {}; return this; }, end(b?: string | Buffer) { this.body = b ?? ""; return this; } };
    const chunks = o.body ? [Buffer.from(o.body)] : [];
    const req = Object.assign((async function* () { yield* chunks; })(), { method, headers: { host: "mormo.example", ...(o.cookie === false ? {} : { cookie: "s=1" }), ...o.headers }, resume() {} });
    await route(req as unknown as IncomingMessage, res as unknown as ServerResponse, new URL(url, "https://mormo.example"), { "Content-Security-Policy": "default" });
    return res;
  };
  return { db, cfg, pages, call };
}

// WCAG 2 relative luminance and contrast ratio.
function lum(hex: string): number {
  const c = hex.replace("#", "").match(/../g)!.map((x) => parseInt(x, 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}
const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};

test("brief themes: every text color reads at WCAG AA (4.5:1) on its backgrounds, light and dark", () => {
  for (const [theme, modes] of Object.entries(THEME_TOKENS)) {
    for (const [mode, t] of Object.entries(modes)) {
      for (const fg of ["ink", "mute", "link", "ok", "warn", "bad", "accent"] as const) {
        for (const bg of ["bg", "tile"] as const) {
          const r = contrast(t[fg], t[bg]);
          assert.ok(r >= 4.5, `${theme} ${mode}: ${fg} ${t[fg]} on ${bg} ${t[bg]} is ${r.toFixed(2)}:1`);
        }
      }
    }
  }
});

test("brief themes: five designs plus the plain default, each light and dark, phone first, nothing external, no emoji", () => {
  assert.deepEqual([...BRIEF_THEMES], ["plain", "mono", "editorial", "ledger", "timeline", "swiss"]);
  for (const t of BRIEF_THEMES) {
    const css = briefThemeCss(t, fontFaceCss([{ name: "berkeley-mono-400-normal.woff2", path: "/x", weight: 400, style: "normal", ext: "woff2" }]));
    assert.ok(!/@import|https?:|url\((?!"\/briefs\/font\/)/.test(css), `${t}: loads nothing but the font from this server`);
    assert.doesNotMatch(css + THEME_INFO[t].name + THEME_INFO[t].summary, /\p{Extended_Pictographic}/u, `${t}: no emoji`);
    // Nothing wider than the phone: fixed widths stay under 390px and grid tracks can shrink.
    for (const m of css.replace(/@media\([^)]*\)/g, "").matchAll(/(?<![-\w])(?:min-)?width:(\d+)px/g)) assert.ok(Number(m[1]) <= 390, `${t}: ${m[0]}`);
    assert.doesNotMatch(css, /repeat\(\d,\s*\d+px\)|grid-template-columns:\s*\d+px/, `${t}: grid tracks are fractions`);
    if (t === "plain") {
      assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|color|font|background/i, "plain is the shared look: layout only");
      continue;
    }
    assert.match(css, /@media\(prefers-color-scheme:dark\)\{:root\{--bg:/, `${t}: a dark version`);
    assert.match(css, /--bm:"Berkeley Mono"/, `${t}: Berkeley Mono, falling back to the system mono`);
    assert.match(css, /@font-face\{font-family:"Berkeley Mono";src:url\("\/briefs\/font\/berkeley-mono-400-normal\.woff2"\) format\("woff2"\)/);
  }
  // The specifics the owner asked for.
  assert.match(briefThemeCss("mono"), /dl\.figures\{display:grid;grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/, "mono: a 3-up grid");
  assert.match(briefThemeCss("editorial"), /h2 \.n\{position:absolute;left:0/, "editorial: numbers in a gutter");
  assert.match(briefThemeCss("ledger"), /\.st\.ok::before\{background:var\(--ok\)\}/, "ledger: colored status dots");
  assert.match(briefThemeCss("timeline"), /\.timeline\{border-left:/, "timeline: a time rail");
  assert.match(briefThemeCss("timeline"), /ul\.todo li::before/, "timeline: a checklist");
  assert.match(briefThemeCss("swiss"), /dd\{font-size:40px/, "swiss: large numerals");
  assert.equal(new Set(Object.values(THEME_TOKENS.swiss.light).filter((c) => !/^#(?:([0-9a-f])\1\1|([0-9a-f]{2})\2\2)$/i.test(c) && c !== THEME_TOKENS.swiss.light.link && c !== THEME_TOKENS.swiss.light.ok && c !== THEME_TOKENS.swiss.light.warn)).size, 1, "swiss: one accent");
});

test("brief themes: the plain look until the owner picks; then every brief page, the archive and the portal's copy follow", async () => {
  const { db, pages, call } = setup();
  const id = saveBrief(db, { kind: "morning", title: "Tuesday", html: V2_BRIEF }, Date.now());
  assert.equal(briefTheme(db), "plain");
  const page = async () => String((await call("GET", pages.signedLink(`/briefs/${id}`), { cookie: false })).body);
  const plain = await page();
  assert.ok(plain.includes(briefThemeCss("plain") + "</style>"));
  assert.ok(!plain.includes("--bm:"), "no designed theme yet");
  // The fix holds in the shipped page itself, whatever the theme.
  const text = readAsText(plain.slice(plain.indexOf('<article class="brief">')));
  assert.match(text, /next up\n10:00a tailscale review/);
  assert.match(text, /01 Needs you/);

  for (const t of BRIEF_THEMES.filter((x) => x !== "plain")) {
    setBriefTheme(db, t);
    assert.ok((await page()).includes(briefThemeCss(t, fontFaceCss())), `${t}: the brief`);
    assert.ok(String((await call("GET", pages.signedLink("/briefs"), { cookie: false })).body).includes(briefThemeCss(t, fontFaceCss())), `${t}: the archive`);
    assert.ok(archivePage(db, pages, TZ).includes(briefThemeCss(t, fontFaceCss())));
  }
  // An unknown stored value falls back to plain rather than breaking the page.
  db.prepare("UPDATE kv SET value = 'neon' WHERE key = 'brief_theme'").run();
  assert.equal(briefTheme(db), "plain");
  // The portal renders through briefPage with briefTheme(db), like the owner's pages.
  assert.match(briefPage("T", V2_BRIEF, "/portal/briefs", undefined, "ledger"), /\.st::before/);
});

test("brief themes: Berkeley Mono served from this server, only the installed files, behind font-src 'self'", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mormo-fonts-"));
  mkdirSync(join(dir, "berkeley"));
  for (const f of ["BerkeleyMono-Regular.ttf", "BerkeleyMono-Regular.woff2", "BerkeleyMono-Bold.otf", "BerkeleyMono-Italic.woff2", "BerkeleyMono-Thin.ttf", "Other-Regular.ttf"]) writeFileSync(join(dir, "berkeley", f), `font:${f}`);
  const fonts = findFonts([dir]);
  assert.deepEqual(fonts.map((f) => f.name), ["berkeley-mono-400-italic.woff2", "berkeley-mono-400-normal.woff2", "berkeley-mono-700-normal.otf"], "woff2 over ttf, regular to bold, no other families");
  setBriefFonts(fonts);
  try {
    const { call } = setup();
    const ok = await call("GET", "/briefs/font/berkeley-mono-400-normal.woff2", { cookie: false });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers["Content-Type"], "font/woff2");
    assert.equal(String(ok.body), "font:BerkeleyMono-Regular.woff2");
    for (const bad of ["/briefs/font/../../etc/passwd", "/briefs/font/BerkeleyMono-Regular.ttf", "/briefs/font/", "/briefs/font/berkeley-mono-400-normal.woff2/x"]) assert.equal((await call("GET", bad, { cookie: false })).status, 404, bad);
    assert.match(BRIEF_CSP, /font-src 'self'/);
    assert.ok(!/https?:|script-src/.test(BRIEF_CSP), "still no scripts and no external hosts");
    // A portal user's brief page loads the same font; their guard lets only these file names through.
    assert.ok(PORTAL_PATHS.some((p) => p.test("/briefs/font/berkeley-mono-400-normal.woff2")));
    assert.ok(!PORTAL_PATHS.some((p) => p.test("/briefs/font/../1")) && !PORTAL_PATHS.some((p) => p.test("/briefs/1")) && !PORTAL_PATHS.some((p) => p.test("/briefs/designs")));
  } finally {
    setBriefFonts(undefined);
  }
});

test("brief designs: behind the login, a page per design with the latest brief, and the switch", async () => {
  const { db, call } = setup();
  assert.equal((await call("GET", "/briefs/designs", { cookie: false })).status, 303, "no session: to the sign-in page");
  assert.equal((await call("POST", "/briefs/designs", { cookie: false, body: "theme=ledger" })).status, 303);
  assert.equal(briefTheme(db), "plain", "nothing changed without a session");

  const empty = await call("GET", "/briefs/designs");
  assert.match(String(empty.body), /No briefs yet/);
  assert.equal((await call("GET", "/briefs/designs/mono")).status, 404, "no brief to show");

  saveBrief(db, { kind: "morning", title: "Old", html: "<p>old</p>" }, Date.now() - 86400_000);
  saveBrief(db, { kind: "morning", title: "Tuesday <b>", html: V2_BRIEF }, Date.now());
  const index = await call("GET", "/briefs/designs");
  assert.equal(index.status, 200);
  assert.match(index.headers["Content-Security-Policy"]!, /frame-src 'self'/);
  assert.match(index.headers["Content-Security-Policy"]!, /form-action 'self'/);
  const html = String(index.body);
  for (const t of BRIEF_THEMES) assert.match(html, new RegExp(`<iframe src="/briefs/designs/${t}" title="[^"]+" width="390"`), t);
  assert.match(html, /Tuesday &#60;b&#62;/, "the brief's title escaped");
  assert.doesNotMatch(html, /<script/i);

  for (const t of BRIEF_THEMES) {
    const p = await call("GET", `/briefs/designs/${t}`);
    assert.equal(p.status, 200, t);
    assert.match(p.headers["Content-Security-Policy"]!, /frame-ancestors 'self'/);
    const body = String(p.body);
    assert.ok(body.includes(briefThemeCss(t as BriefTheme, fontFaceCss())), `${t}: in its own theme`);
    assert.match(body, /tailscale review/, `${t}: the latest brief`);
    assert.doesNotMatch(body, /<p>old<\/p>/);
  }
  assert.equal((await call("GET", "/briefs/designs/neon")).status, 404);

  // The switch: same-site only, and only a theme from the list.
  assert.equal((await call("POST", "/briefs/designs", { body: "theme=ledger", headers: { "sec-fetch-site": "cross-site" } })).status, 400);
  assert.equal((await call("POST", "/briefs/designs", { body: "theme=ledger", headers: { origin: "https://evil.example" } })).status, 400);
  assert.equal((await call("POST", "/briefs/designs", { body: "theme=neon", headers: { "sec-fetch-site": "same-origin" } })).status, 400);
  assert.equal((await call("POST", "/briefs/designs", { body: `theme=ledger&x=${"a".repeat(2000)}`, headers: { "sec-fetch-site": "same-origin" } })).status, 400, "a big body is refused");
  assert.equal(briefTheme(db), "plain");
  const set = await call("POST", "/briefs/designs", { body: "theme=ledger", headers: { "sec-fetch-site": "same-origin" } });
  assert.equal(set.status, 303);
  assert.equal(set.headers.Location, "/briefs/designs/ledger");
  assert.equal(briefTheme(db), "ledger");
  assert.match(String((await call("GET", "/briefs/designs/ledger")).body), /in use for every brief page/);
});

test("brief_theme: shows the theme, the options and the gallery; switches only to a listed theme", async () => {
  const { db, cfg } = setup();
  const tool = toolByName.get("brief_theme")!;
  const ctx = { cfg, db } as unknown as ToolCtx;
  assert.deepEqual(await tool.run({}, ctx), { theme: "plain", options: [...BRIEF_THEMES], gallery: "https://mormo.example/briefs/designs" });
  assert.equal(((await tool.run({ theme: "swiss" }, ctx)) as { theme: string }).theme, "swiss");
  assert.equal(briefTheme(db), "swiss");
  assert.equal(tool.input.safeParse({ theme: "neon" }).success, false);
});
