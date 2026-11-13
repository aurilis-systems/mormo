import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config.js";
import { openDb } from "../src/db.js";
import { LOGO_DIR, AVATAR, iconLinks, iconsHash, loadIcons } from "../src/icons.js";
import { Pages, renderPage } from "../src/pages.js";
import { Share } from "../src/share.js";

// The committed raster files when gen.py has been run, stand-ins otherwise: the server only
// passes bytes through, so a bare ICO header and PNG signature will do.
const real = (f: string) => (existsSync(join(LOGO_DIR, f)) ? readFileSync(join(LOGO_DIR, f)) : undefined);
const ICO = real("favicon.ico") ?? Buffer.from([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 22, 0, 0, 0]);
const PNG180 = real("mormo-logo-180.png") ?? Buffer.from("\x89PNG\r\n\x1a\nstub", "binary");

function iconDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mormo-icons-"));
  writeFileSync(join(dir, "favicon.ico"), ICO);
  writeFileSync(join(dir, "mormo-logo-small.svg"), readFileSync(join(LOGO_DIR, "mormo-logo-small.svg")));
  writeFileSync(join(dir, "mormo-logo-180.png"), PNG180);
  return dir;
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

test("logo: committed SVGs are the generator's output, and the avatar path is under design/", () => {
  const full = readFileSync(join(LOGO_DIR, "mormo-logo.svg"), "utf8");
  const small = readFileSync(join(LOGO_DIR, "mormo-logo-small.svg"), "utf8");
  // The M's 18 dots plus the orange cursor.
  assert.equal((full.match(/r="34"/g) ?? []).length, 19);
  assert.equal((small.match(/r="62"/g) ?? []).length, 19);
  assert.match(full, /<circle cx="782" cy="782" r="34" fill="#e07a2e"\/>/);
  assert.match(small, /<circle cx="962" cy="962" r="62" fill="#e07a2e"\/>/);
  assert.ok(existsSync(join(LOGO_DIR, "gen.py")));
  assert.ok(AVATAR.endsWith(join("design", "logo", "mormo-logo-512.png")));
});

test("renderPage: tailnet pages link icons at the root; public ones only where Share put them", () => {
  const priv = renderPage("t", "hi");
  assert.ok(priv.includes(iconLinks("/")));
  assert.match(priv, /<link rel="icon" href="\/favicon.svg" type="image\/svg\+xml">/);
  assert.match(priv, /<link rel="icon" href="\/favicon.ico"/);
  assert.match(priv, /<link rel="apple-touch-icon" href="\/apple-touch-icon.png">/);

  assert.ok(!renderPage("t", "hi", { public: true }).includes("rel=\"icon\""), "no upload, no links that would 404");
  const pub = renderPage("t", "hi", { public: true, iconBase: "https://share.example/m/icons/abc/" });
  assert.ok(pub.includes(iconLinks("https://share.example/m/icons/abc/")));
  // The public CSP lets same-origin icons load, and still nothing remote.
  assert.match(pub, /img-src data: 'self';/);
  // Markdown images still render as links, not <img>.
  assert.ok(!renderPage("t", "![x](/favicon.ico)").includes("<img"));
});

test("pages server: /favicon.ico and friends are images, and served pages carry the icon links", async () => {
  const home = mkdtempSync(join(tmpdir(), "mormo-pages-"));
  const port = await freePort();
  const cfg = { home, pages: { listen_host: "127.0.0.1", listen_port: port, base_url: `http://127.0.0.1:${port}` } } as unknown as Config;
  const pages = new Pages(cfg, () => ({}), undefined, loadIcons(iconDir()));
  pages.start();
  try {
    await new Promise((r) => setTimeout(r, 50));
    const base = `http://127.0.0.1:${port}`;
    for (const [path, type] of [
      ["/favicon.ico", "image/x-icon"],
      ["/favicon.svg", "image/svg+xml"],
      ["/apple-touch-icon.png", "image/png"],
    ]) {
      const res = await fetch(base + path!);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get("content-type"), type);
      assert.match(res.headers.get("content-security-policy") ?? "", /img-src data: 'self'/);
    }
    assert.deepEqual(Buffer.from(await (await fetch(`${base}/favicon.ico`)).arrayBuffer()), ICO);
    assert.equal((await fetch(`${base}/mormo-logo-180.png`)).status, 404, "only the public names are served");

    const page = await fetch(pages.publish("Hello", "body"));
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes(iconLinks("/")));
  } finally {
    pages.stop();
  }
});

test("pages server: a missing icon file is a 404, not a crash", async () => {
  const home = mkdtempSync(join(tmpdir(), "mormo-pages-"));
  const port = await freePort();
  const cfg = { home, pages: { listen_host: "127.0.0.1", listen_port: port, base_url: `http://127.0.0.1:${port}` } } as unknown as Config;
  const pages = new Pages(cfg, () => ({}), undefined, loadIcons(mkdtempSync(join(tmpdir(), "mormo-empty-"))));
  pages.start();
  try {
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await fetch(`http://127.0.0.1:${port}/favicon.ico`)).status, 404);
  } finally {
    pages.stop();
  }
});

test("share: icons go up once under the prefix at a hashed path, and public pages link them", async () => {
  const home = mkdtempSync(join(tmpdir(), "mormo-share-"));
  writeFileSync(join(home, "key.json"), JSON.stringify({ client_email: "x@y", private_key: "unused" }), { mode: 0o600 });
  const cfg = { home } as unknown as Config;
  const db = openDb(home);
  const icons = loadIcons(iconDir());
  const share = new Share({ bucket: "b", base_url: "https://share.example", key_file: "key.json", prefix: "m" }, cfg, db, icons);
  const uploads: { name: string; type: string; body: Buffer }[] = [];
  const existing = new Set<string>(["m/icons/" + iconsHash(icons) + "/favicon.svg"]); // left by an earlier run
  (share as unknown as { client: unknown }).client = {
    request: async (o: { url: string; headers: Record<string, string>; data: Buffer }) => {
      const name = new URL(o.url).searchParams.get("name")!;
      if (existing.has(name)) throw Object.assign(new Error("precondition"), { response: { status: 412 } });
      existing.add(name);
      uploads.push({ name, type: o.headers["Content-Type"]!, body: o.data });
      return {};
    },
  };

  await share.publishPage("One", "a");
  await share.publishPage("Two", "b");
  const dir = `m/icons/${iconsHash(icons)}/`;
  const iconUps = uploads.filter((u) => u.name.startsWith("m/icons/"));
  assert.deepEqual(iconUps.map((u) => u.name).sort(), [`${dir}apple-touch-icon.png`, `${dir}favicon.ico`]);
  assert.ok(uploads.every((u) => u.name.startsWith("m/")), "never outside the prefix the role allows");
  const pages = uploads.filter((u) => u.name.endsWith(".html"));
  assert.equal(pages.length, 2);
  for (const p of pages) assert.ok(p.body.toString("utf8").includes(iconLinks(`https://share.example/${dir}`)));
  // Icons aren't share records, so share_delete can't touch them.
  assert.equal(share.list().length, 2);
});

test("share: a failed icon upload doesn't block the page, and is retried next time", async () => {
  const home = mkdtempSync(join(tmpdir(), "mormo-share-"));
  writeFileSync(join(home, "key.json"), JSON.stringify({ client_email: "x@y", private_key: "unused" }), { mode: 0o600 });
  const db = openDb(home);
  const share = new Share({ bucket: "b", base_url: "https://share.example", key_file: "key.json", prefix: "m" }, { home } as unknown as Config, db, loadIcons(iconDir()));
  let failIcons = true;
  const pages: string[] = [];
  (share as unknown as { client: unknown }).client = {
    request: async (o: { url: string; data: Buffer }) => {
      const name = new URL(o.url).searchParams.get("name")!;
      if (name.startsWith("m/icons/") && failIcons) throw Object.assign(new Error("boom"), { response: { status: 503 } });
      if (name.endsWith(".html")) pages.push(o.data.toString("utf8"));
      return {};
    },
  };
  await share.publishPage("One", "a");
  failIcons = false;
  await share.publishPage("Two", "b");
  assert.ok(!pages[0]!.includes('rel="icon"'));
  assert.ok(pages[1]!.includes('rel="apple-touch-icon"'));
});
