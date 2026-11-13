import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sites } from "../src/sites.js";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "sites-"));
  for (const d of [".staging", "preview", "public"]) mkdirSync(join(dir, d));
  return { dir, sites: new Sites({ dir, preview_url: "https://preview.example/", public_url: "https://public.example" }) };
}
const f = (path: string, text: string) => ({ path, data: Buffer.from(text) });

test("publishes a preview, readable by group, and replaces it in place", () => {
  const { dir, sites } = setup();
  const r = sites.publishPreview("pink-bat", [f("index.html", "<h1>v1</h1>"), f("sprites/bat.png", "png")]);
  assert.equal(r.url, "https://preview.example/pink-bat/");
  assert.equal(readFileSync(join(dir, "preview/pink-bat/index.html"), "utf8"), "<h1>v1</h1>");
  assert.equal(statSync(join(dir, "preview/pink-bat/sprites/bat.png")).mode & 0o777, 0o640);
  assert.equal(statSync(join(dir, "preview/pink-bat")).mode & 0o7777, 0o750, "never sets setgid (RestrictSUIDSGID)");
  sites.publishPreview("pink-bat", [f("index.html", "<h1>v2</h1>")]);
  assert.equal(readFileSync(join(dir, "preview/pink-bat/index.html"), "utf8"), "<h1>v2</h1>");
  assert.deepEqual(readdirSync(join(dir, "preview/pink-bat")), ["index.html"]);
  assert.deepEqual(readdirSync(join(dir, ".staging")), [], "staging is cleaned up");
});

test("rejects bad names, paths, types and sites without index.html", () => {
  const { sites } = setup();
  assert.throws(() => sites.publishPreview("../x", [f("index.html", "")]), /site names/);
  assert.throws(() => sites.publishPreview("Pink", [f("index.html", "")]), /site names/);
  for (const p of ["../index.html", ".htaccess", "a/b/c.js", "/etc.js", "a\\b.js", "a/../b.js"]) {
    assert.throws(() => sites.publishPreview("x", [f("index.html", ""), f(p, "")]), /bad path/, p);
  }
  assert.throws(() => sites.publishPreview("x", [f("index.html", ""), f("run.sh", "")]), /not allowed/);
  assert.throws(() => sites.publishPreview("x", [f("game.js", "")]), /index\.html/);
});

test("going public copies the preview, and refuses if it changed since approval", () => {
  const { dir, sites } = setup();
  assert.throws(() => sites.promote("nope"), /no preview/);
  sites.publishPreview("game", [f("index.html", "v1")]);
  const approved = sites.describe("preview", "game").hash;
  sites.publishPreview("game", [f("index.html", "v2 sneaky")]);
  assert.throws(() => sites.promote("game", approved), /changed/);
  assert.equal(readdirSync(join(dir, "public")).length, 0);
  const r = sites.promote("game", sites.describe("preview", "game").hash);
  assert.equal(r.url, "https://public.example/game/");
  assert.equal(readFileSync(join(dir, "public/game/index.html"), "utf8"), "v2 sneaky");
  assert.deepEqual(sites.list().map((s) => [s.name, s.public_matches_preview]), [["game", true]]);
  assert.equal(sites.delete("public", "game"), true);
  assert.equal(sites.delete("public", "game"), false);
  assert.equal(sites.list()[0]!.public, undefined);
});

test("refuses to start without the host directories", () => {
  const dir = mkdtempSync(join(tmpdir(), "sites-"));
  writeFileSync(join(dir, "x"), "");
  assert.throws(() => new Sites({ dir, preview_url: "https://a.example", public_url: "https://b.example" }), /setup-sites/);
});

test("leftovers from a crashed publish are cleared on start", () => {
  const { dir } = setup();
  mkdirSync(join(dir, ".staging/old-game-abcd"));
  writeFileSync(join(dir, ".staging/old-game-abcd/index.html"), "x");
  new Sites({ dir, preview_url: "https://a.example", public_url: "https://b.example" });
  assert.deepEqual(readdirSync(join(dir, ".staging")), []);
});
