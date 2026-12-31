import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { recentLogs } from "../src/log.js";
import { Pages, renderPage } from "../src/pages.js";
import { Vault } from "../src/vault.js";
import { OWNER, Passkeys } from "../src/bot/passkey.js";
import { AppAuth, apodRoute } from "../src/app.js";
import { ApodSite, ApodSource, renderApodPage } from "../src/apod.js";
import { briefLink, briefsRoute, saveBrief } from "../src/briefs.js";
import { reportLink, reportsRoute, saveReport } from "../src/reports.js";
import { Portal } from "../src/portal.js";
import { PDF_CLIENT, PDF_FILES, PDF_PATH, pdfFileName, pdfRoute, withPdfExport } from "../src/pdf-export.js";
import type { Config } from "../src/config.js";

const BASE = "https://mormo.example";
const PKG = new URL("../node_modules/bloodpdf/", import.meta.url);
const NOW = Date.parse("2026-12-29T17:00:00Z");
const ROWS = Array.from({ length: 90 }, (_, i) => ({ label: `Row ${i}`, value: `${i}.50` }));

/** The pages server with the four page types and the asset route, as main.ts wires them. */
async function setup(dir?: string) {
  const port = await new Promise<number>((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
  const home = mkdtempSync(join(tmpdir(), "mormo-pdf-"));
  const vaultDir = join(home, "vault");
  mkdirSync(vaultDir);
  writeFileSync(join(vaultDir, "Trip plan.md"), "# Trip plan\n\nPack light.\n");
  const db = openDb(home);
  const cfg = { home, timezone: "UTC", pages: { listen_host: "127.0.0.1", listen_port: port, base_url: BASE } } as unknown as Config;
  const pages = new Pages(cfg, () => ({}), new Vault({ path: vaultDir, mac_path: "", obsidian_vault: "" }), new Map());
  const clock = () => NOW;
  const passkeys = new Passkeys(db, BASE, clock);
  const auth = new AppAuth(db, passkeys, BASE, clock);
  const nasa = async (url: string) =>
    url.includes("apod-basic")
      ? Response.json({ date: "2026-12-29", title: "Red Moon", explanation: "About it.", media_type: "image", hdurl: "https://assets.science.nasa.gov/a.jpg" })
      : new Response(Buffer.from("JPEG"), { headers: { "content-type": "image/jpeg" } });
  const site = new ApodSite(new ApodSource(nasa, clock), renderApodPage, clock);
  pages.route("/briefs", briefsRoute(db, pages, "UTC"));
  pages.route("/reports", reportsRoute(db, pages, "UTC", clock));
  pages.route("/apod", apodRoute(auth, site));
  pages.route(PDF_PATH, pdfRoute(auth, dir));
  pages.start();
  await new Promise((r) => setTimeout(r, 50));
  const brief = saveBrief(db, { kind: "morning", title: "Tuesday, Dec 29: Dentist at 3", html: "<body><h1>Hi</h1><script>alert(1)</script><p>Rain.</p></body>" }, NOW);
  const report = saveReport(db, { kind: "wx", title: "Rates", headline: "Down −5% → cheaper.", sections: [{ title: "All", rows: ROWS, chart: { points: [{ x: "a", y: 1 }, { x: "b", y: 2 }] } }] }, NOW);
  const cookie = auth.signIn(OWNER).split(";")[0]!;
  const get = (url: string, c?: string) => fetch(`http://127.0.0.1:${port}${url.replace(BASE, "")}`, { redirect: "manual", headers: c ? { cookie: c } : {} });
  const links = { apod: "/apod/2026-12-29", brief: briefLink(pages, brief), wx: reportLink(pages, report), vault: pages.vaultLink("Trip plan.md") };
  return { db, pages, passkeys, site, cookie, get, links, stop: () => pages.stop() };
}

test("pdf export: all four page types have the button, and a CSP opened only for it", async () => {
  const s = await setup();
  try {
    const names = { apod: "apod-2026-12-29-red-moon.pdf", brief: "brief-2026-12-29-dentist-at-3.pdf", wx: "wx-2026-12-29-rates.pdf", vault: "vault-trip-plan.pdf" };
    for (const [kind, url] of Object.entries(s.links)) {
      const r = await s.get(url, s.cookie);
      assert.equal(r.status, 200, kind);
      const html = await r.text();
      assert.ok(html.includes(`data-name="${names[kind as keyof typeof names]}"`), `${kind}: ${/data-name="[^"]*"/.exec(html)}`);
      const csp = r.headers.get("content-security-policy")!;
      const nonce = /script-src 'nonce-([^']+)' 'wasm-unsafe-eval'; connect-src 'self'$/.exec(csp)?.[1];
      assert.ok(nonce, `${kind}: ${csp}`);
      assert.doesNotMatch(csp, /'unsafe-eval'|https?:|script-src[^;]*('self'|'unsafe-inline')/, kind);
      assert.match(csp, /^default-src 'none'/, kind);
      assert.deepEqual(html.match(/<script\b[^>]*>/g), [`<script type="module" nonce="${nonce}">`], `${kind}: only our script`);
      assert.ok(html.indexOf("<script") < html.indexOf("<body"), `${kind}: ahead of the content`);
    }
    // Each still needs what it needed before.
    assert.equal((await s.get(s.links.apod)).status, 303);
    for (const url of [s.links.brief, s.links.wx, s.links.vault]) assert.equal((await s.get(url.replace(/\?k=.*/, "?k=x"), s.cookie)).status, 404, url);
  } finally {
    s.stop();
  }
});

test("pdf export: public and portal pages have no button and keep their own CSP", async () => {
  const s = await setup();
  try {
    const pub = await s.site.handle("/apod/2026-12-29");
    assert.equal(pub.status, 200);
    const portal = new Portal({ db: s.db, passkeys: s.passkeys, baseUrl: BASE, alert: async () => {}, text: async () => {}, now: () => NOW });
    portal.add("guest", "Guest", ["briefs", "library"]);
    const cookie = portal.signIn("guest").split(";")[0]!;
    const bodies = [String(pub.body), renderPage("Shared", "text", { public: true })];
    const policies = [pub.headers["Content-Security-Policy"]!];
    for (const path of ["/portal/briefs/1", "/portal/library/1"]) {
      const res = { status: 0, body: "", headers: {} as Record<string, string>, writeHead(st: number, h: Record<string, string>) { this.status = st; this.headers = h; return this; }, end(b: string) { this.body = b; return this; } };
      await portal.handle({ method: "GET", headers: { cookie } } as unknown as IncomingMessage, res as unknown as ServerResponse, new URL(path, BASE), {});
      assert.equal(res.status, 200, path);
      bodies.push(res.body);
      policies.push(res.headers["Content-Security-Policy"]!);
    }
    for (const b of bodies) assert.doesNotMatch(b, /<script|<button|pdf-export/);
    for (const p of policies) assert.doesNotMatch(p, /script-src|wasm/);
  } finally {
    s.stop();
  }
});

test("pdf export: the renderer's files need a session, and nothing else in the package is served", async () => {
  const s = await setup();
  try {
    for (const [name, f] of Object.entries(PDF_FILES)) {
      const out = await s.get(PDF_PATH + name);
      assert.equal(out.status, 303, name);
      assert.equal(out.headers.get("location"), "/app/login");
      assert.equal((await s.get(PDF_PATH + name, "mormo_session=nope")).status, 303, name);
      const r = await s.get(PDF_PATH + name, s.cookie);
      assert.equal(r.status, 200, name);
      assert.equal(r.headers.get("content-type"), f.type);
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), readFileSync(new URL(name, PKG)), name);
    }
    for (const p of ["", "package.json", "README.md", "constructor", "..%2f..%2fpackage.json"]) assert.equal((await s.get(PDF_PATH + p, s.cookie)).status, 404, p);
  } finally {
    s.stop();
  }
});

test("pdf export: a file that doesn't match its pinned hash is refused and logged", async () => {
  assert.deepEqual(Object.fromEntries(Object.entries(PDF_FILES).map(([n, f]) => [n, f.sha256])), {
    "bloodpdf.wasm": "65fbd66e6ebf14f7840dbe59b1f25099d9005efc9b99742726b29d643924847b",
    "index.mjs": "6abd8548f51acb019e84077a5a7128d96081a2ab531d923e045b54d0c14584ab",
  });
  const dir = mkdtempSync(join(tmpdir(), "mormo-pdf-pkg-"));
  cpSync(PKG, dir, { recursive: true });
  const s = await setup(dir);
  try {
    // Changed under a running server: the good copy was served a moment before.
    assert.equal((await s.get(`${PDF_PATH}index.mjs`, s.cookie)).status, 200);
    appendFileSync(join(dir, "index.mjs"), "\n");
    const r = await s.get(`${PDF_PATH}index.mjs`, s.cookie);
    assert.equal(r.status, 503);
    assert.equal(await r.text(), "unavailable\n");
    const logged = recentLogs(1)[0]!;
    assert.deepEqual([logged.level, logged.fields?.file, logged.fields?.want], ["error", "index.mjs", PDF_FILES["index.mjs"]!.sha256]);
    rmSync(join(dir, "bloodpdf.wasm"));
    assert.equal((await s.get(`${PDF_PATH}bloodpdf.wasm`, s.cookie)).status, 503, "missing");
  } finally {
    s.stop();
  }
});

test("pdf export: server code never imports bloodpdf", () => {
  // Running every module can't show this (main.ts starts Mormo), so the import specifiers are read.
  const src = new URL("../src/", import.meta.url);
  for (const f of readdirSync(src, { recursive: true, encoding: "utf8" }).filter((n) => n.endsWith(".ts"))) {
    const text = readFileSync(new URL(f, src), "utf8");
    assert.doesNotMatch(text, /(?:\bfrom|\bimport|\bimport\s*\(|\brequire\s*\(|\bresolve\s*\()\s*["'`][^"'`\n]*bloodpdf/, f);
  }
});

test("pdf export: filenames hold the kind, date and title, and nothing a filesystem minds", () => {
  assert.equal(pdfFileName({ kind: "report", title: "../a/b\\c: \"x\" <y>\n", date: "2026-12-29" }), "report-2026-12-29-a-b-c-x-y.pdf");
  assert.equal(pdfFileName({ kind: "vault", title: "2026-12-29", date: "2026-12-29" }), "vault-2026-12-29.pdf");
  assert.equal(pdfFileName({ kind: "vault", title: "🔑" }), "vault.pdf");
  assert.equal(pdfFileName({ kind: "brief", title: "Café à 3h" }), "brief-café-à-3h.pdf");
  // A hostile title stays inside its attribute.
  assert.ok(withPdfExport('<head></head><div class="wrap">', "x", { kind: "k", title: '"><b>$&' }).html.includes('data-title="&#34;&#62;&#60;b&#62;$&#38;"'));
});

// A 1x1 JPEG, standing in for what the browser's canvas makes of a picture.
const JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

/**
 * Runs the page's own script and clicks the button, with just enough of a browser around it: the
 * page's content as a string, one picture, and the real renderer. The files come from `files`.
 */
async function click(content: string, o: { files?: () => Promise<unknown>; broken?: boolean } = {}) {
  const status = { textContent: "" };
  const saved: { name: string; blob?: Blob }[] = [];
  let onclick: (() => Promise<void>) | undefined;
  let html = content;
  const btn = { disabled: false, dataset: { title: "Rates", name: "wx.pdf", line: "wx · today" }, addEventListener: (_: string, f: () => Promise<void>) => void (onclick = f) };
  const img = { getAttribute: () => "Moon", decode: async () => { if (o.broken) throw new Error("broken"); }, naturalWidth: 3000, naturalHeight: 1500 };
  const placed = { replaceWith: (n: string | { attrs: Record<string, string> }) => void (html = html.replace("<img>", () => (typeof n === "string" ? n : `<img ${Object.entries(n.attrs).map(([k, v]) => `${k}="${v}"`).join(" ")}>`))) };
  const has = content.includes("<img>");
  const copy = { get innerHTML() { return html; }, querySelector: () => ({ nextElementSibling: null, remove() {} }), querySelectorAll: (q: string) => (q === "img" && has ? [placed] : []) };
  const live = { cloneNode: () => copy, querySelectorAll: () => (has ? [img] : []) };
  const bar = { querySelector: (q: string) => (q === "button" ? btn : status), parentElement: live };
  let blob: Blob | undefined;
  const document = {
    querySelector: () => bar,
    body: { append() {} },
    createElement: (tag: string) =>
      tag === "canvas"
        ? { getContext: () => ({ fillRect() {}, drawImage() {} }), toDataURL: () => JPEG }
        : { attrs: {} as Record<string, string>, download: "", setAttribute(k: string, v: string) { this.attrs[k] = v; }, click() { saved.push({ name: this.download, blob }); }, remove() {} },
  };
  const url = { createObjectURL: (b: Blob) => ((blob = b), "blob:x"), revokeObjectURL() {} };
  const files = o.files ?? (async () => new Response(readFileSync(new URL("bloodpdf.wasm", PKG))));
  const script = PDF_CLIENT.replace(`import('${PDF_PATH}index.mjs')`, () => `import(${JSON.stringify(new URL("index.mjs", PKG).href)})`);
  new Function("document", "fetch", "URL", "location", "setTimeout", "console", script)(document, files, url, { host: "mormo.example" }, () => {}, { error() {} });
  await onclick!();
  assert.equal(btn.disabled, false, "ready for another try");
  return { status: status.textContent, saved, pdf: saved[0]?.blob && Buffer.from(await saved[0].blob.arrayBuffer()) };
}

test("pdf export: the page's script renders a real report to a valid Letter PDF", async () => {
  const s = await setup();
  let page: string;
  try {
    page = await (await s.get(s.links.wx)).text();
  } finally {
    s.stop();
  }
  const content = page.slice(page.indexOf("<h1>"), page.indexOf("<hr><footer")) + "<img>";
  const { status, saved, pdf } = await click(content);
  assert.equal(status, "", "no complaints");
  assert.equal(saved[0]!.name, "wx.pdf");
  assert.equal(pdf!.subarray(0, 5).toString(), "%PDF-");
  const raw = pdf!.toString("latin1");
  assert.match(raw, /startxref\s+\d+\s+%%EOF\s*$/);
  assert.match(raw, /\/MediaBox \[0 0 612 792\]/);
  assert.ok(Number(/\/Count (\d+)/.exec(raw)![1]) > 1, "more than a page");
  assert.match(raw, /\/Subtype \/Image/, "the picture is in it");
});

test("pdf export: the owner is told when something is left out or fails", async () => {
  assert.equal((await click("<p>a</p><img>", { broken: true })).status, "Saved, but a picture couldn't be included.");
  assert.equal((await click("<p>−5 → 6 ✓ é € “q”</p>")).status, "", "common signs have a plain spelling");
  assert.equal((await click("<p>日本 🔑</p>")).status, "Saved, but some symbols or letters couldn't be included.");
  const signedOut = await click("<p>a</p>", { files: async () => ({ type: "opaqueredirect", ok: false }) });
  assert.deepEqual([signedOut.status, signedOut.saved.length], ["Sign in to Mormo in this browser, then try again.", 0]);
  assert.equal((await click("<p>a</p>", { files: async () => new Response("unavailable", { status: 503 }) })).status, "PDF export isn't available right now.");
  assert.equal((await click("<p>a</p>", { files: async () => new Response("not wasm") })).status, "Couldn't make the PDF.");
});
