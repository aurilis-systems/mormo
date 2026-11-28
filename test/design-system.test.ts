import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as ui from "../src/ui/index.js";

// The design system (src/ui, docs/design-system.md): one stylesheet and one set of render helpers
// for every private page. These checks keep pages from growing their own colors again, pin the
// rules the owner set (one line per item, no repeated labels, hidden empty fields, 44px taps, no
// sideways scroll), and keep the doc in step with the code.

const root = fileURLToPath(new URL("../", import.meta.url));
const HEX = /(?<![\w&])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g;

/**
 * Files that still carry colors of their own, each for a reason. Out of scope for the design
 * system: model-written brief and report HTML, public pages, images. The rest haven't moved yet;
 * take a file off this list when it moves onto src/ui.
 */
const NOT_ON_UI: Record<string, string> = {
  "src/report-template.ts": "the reports and brief template, after the same brief design (not moved yet)",
  "src/status-page.ts": "the public status page (out of scope: public)",
  "src/render.ts": "text rendered as SVG images, not a page",
  "src/bot/qr.ts": "a QR code: black on white to scan",
  "src/pages.ts": "vault /v/ view, page_publish pages and galleries (not moved yet)",
  "src/bot/web.ts": "the bot dashboard (not moved yet)",
  "src/vaultshare.ts": "vault share pages (not moved yet)",
  "src/secrets.ts": "one-time secret pages (not moved yet)",
};

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? tsFiles(join(dir, d.name)) : d.name.endsWith(".ts") ? [join(dir, d.name)] : []));
}

test("design system: no page under src/ defines hex colors outside src/ui/", () => {
  const offenders: string[] = [];
  const seen = new Set<string>();
  for (const f of tsFiles(join(root, "src"))) {
    const rel = relative(root, f).split("\\").join("/");
    if (rel.startsWith("src/ui/")) continue;
    const hits = readFileSync(f, "utf8").match(HEX);
    if (!hits) continue;
    if (rel in NOT_ON_UI) seen.add(rel);
    else offenders.push(`${rel}: ${[...new Set(hits)].join(" ")}`);
  }
  assert.deepEqual(offenders, [], "use src/ui's classes or var(--…) tokens instead");
  for (const f of Object.keys(NOT_ON_UI)) assert.ok(seen.has(f), `${f} has no hex colors any more: take it off NOT_ON_UI`);
});

test("design system: the pages moved onto it use the shared stylesheet", async () => {
  for (const f of ["src/app.ts", "src/ops.ts", "src/briefs.ts", "src/changes.ts", "src/activity.ts"]) {
    const src = readFileSync(join(root, f), "utf8");
    assert.match(src, /from "\.\/ui\/index\.js"/, `${f} imports src/ui`);
    assert.doesNotMatch(src, /<!DOCTYPE html>/, `${f} builds its page with ui.page(), not its own shell`);
  }
});

test("design system: the brief design's tokens, light and dark", () => {
  const css = ui.UI_CSS;
  assert.match(css, /:root\{--bg:#f4f1ea;--ink:#1a1a1a;--mute:#6f6a60;--rule:#d9d3c6;--card:#fbf9f4;--acc:#e5481e;--ok:#2f8f5b;--warn:#c98a10;--bad:#d23b2a;/);
  assert.match(css, /prefers-color-scheme:dark\)\{:root\{--bg:#121211;--ink:#ece8df;--mute:#8d887d;--rule:#2b2a27;--card:#1a1918;--acc:#ff6a3d\}\}/);
  assert.match(css, /body\{[^}]*font:15px\/1\.45 var\(--sans\)/, "sans body at 15px");
  assert.match(css, /--mono:"Berkeley Mono",ui-monospace/);
  assert.match(css, /\.wrap\{max-width:680px/);
  assert.match(css, /\.sec\{[^}]*font-size:11\.5px;[^}]*text-transform:uppercase/, "small uppercase mono section labels");
  assert.match(css, /\.sec \.n\{color:var\(--acc\)\}/, "with an accent number");
  // Colors come only from the tokens: no hex past the two :root blocks.
  assert.equal(css.split("\n").filter((l) => new RegExp(HEX.source).test(l) &&!l.startsWith(":root") && !l.startsWith("@media(prefers-color-scheme:dark)")).length, 0);
});

test("design system: tap targets of 44px, one-line rows, no sideways scroll", () => {
  const css = ui.UI_CSS;
  for (const sel of [".row", ".nav a", "dl.kv>div", "button", ".top", "details>summary"]) {
    const rule = new RegExp(`(^|\\})${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\{[^}]*min-height:44px`, "m");
    assert.match(css, rule, `${sel} is at least 44px tall`);
  }
  assert.match(css, /\.row \.t\{[^}]*white-space:nowrap;overflow:hidden;text-overflow:ellipsis/, "a row's title is one line");
  assert.match(css, /\.row \.m\{[^}]*white-space:nowrap/);
  assert.match(css, /body\{[^}]*overflow-wrap:anywhere/, "long strings break instead of widening the page");
  assert.match(css, /pre\{[^}]*white-space:pre-wrap/);
  const phone = css.slice(css.indexOf(`@media(max-width:${ui.PHONE_MAX - 0.02}px)`));
  assert.match(phone, /\.tbl thead\{display:none\}/, "no column headers on a phone");
  assert.match(phone, /\.tbl td:empty\{display:none\}/, "empty fields hidden");
});

test("design system: rows, pills, key-values, tables and the empty state", () => {
  assert.equal(ui.toneOf("running"), "ok");
  assert.equal(ui.toneOf("erroring"), "bad");
  assert.equal(ui.toneOf("timed_out"), "bad");
  assert.equal(ui.toneOf("paused"), "warn");
  assert.equal(ui.toneOf("idle"), "idle");
  assert.equal(ui.pill("<x>"), `<b class="pill idle">&#60;x&#62;</b>`, "pill text is escaped");
  assert.equal(ui.sectionHead(1, "Loops"), `<h2 class="sec"><span class="n">01</span>Loops</h2>`);

  assert.equal(ui.row({ title: "a", meta: "b" }), `<div class="row"><span class="l"><span class="t">a</span><span class="m">b</span></span></div>`);
  assert.doesNotMatch(ui.row({ title: "a", meta: "", detail: "" }), /class="(m|d)"/, "empty meta and detail are left out");
  assert.match(ui.row({ title: "a", error: "boom" }), /<span class="d err">boom<\/span>/);
  assert.match(ui.row({ title: "a", href: "/x?a=1&b=2" }), /^<a class="row" href="\/x\?a=1&#38;b=2">/, "the whole row is the link");
  assert.equal(ui.rows([], "nothing waiting"), `<p class="empty">nothing waiting</p>`);

  assert.equal(ui.kv([["vpn", "up"], ["disk", ""], ["eta", undefined]]), `<dl class="kv"><div><dt>vpn</dt><dd>up</dd></div></dl>`, "empty values are hidden");
  assert.equal(ui.kv([["disk", ""]]), "");

  const t = ui.table(["kind", "usd"], [["owner", "$1"], ["bg", ""]], { right: [1] });
  assert.equal(t.match(/<th[ >]/g)!.length, 2, "headers once, not per row");
  assert.match(t, /<td class="w">bg<\/td><td class="r"><\/td>/, "an empty cell stays empty, for the phone CSS to hide");
  assert.equal(ui.table(["a"], [], {}, "none yet"), `<p class="empty">none yet</p>`);

  assert.equal(ui.ago(Date.now() - 6000, Date.now()), "6s ago");
  assert.equal(ui.ago(Date.now() + 10 * 3600_000, Date.now()), "in 10h");
  assert.equal(ui.ago(null, Date.now()), "");
});

test("design system: the page shell, with the nav only when asked (signed in)", () => {
  const p = ui.page({ title: "T <1>", body: "<p>x</p>", refresh: 5, footer: ui.footer(["<a href=\"/\">home</a>"]) });
  assert.match(p, /<title>T &#60;1&#62;<\/title>/);
  assert.match(p, /<meta http-equiv="refresh" content="5">/);
  assert.match(p, /<div class="top"><span><a href="\/">mormo<\/a> · t &#60;1&#62;<\/span><\/div>/);
  assert.match(p, /<footer class="foot"><span><a href="\/">home<\/a><\/span><\/footer>/);
  assert.doesNotMatch(p, /<nav/);
  assert.doesNotMatch(p, /<script/i, "pages stay script-free");
  const signedIn = ui.page({ title: "Ops", body: "", nav: { items: [{ key: "ops", label: "ops", path: "/app/ops" }], current: "ops" } });
  assert.match(signedIn, /<a href="\/app\/ops" aria-current="page">ops<\/a>/);
});

test("docs/design-system.md: names every token and every helper", () => {
  const doc = readFileSync(join(root, "docs/design-system.md"), "utf8");
  for (const [k, v] of [...Object.entries(ui.TOKENS.light), ...Object.entries(ui.TOKENS.dark)]) assert.ok(doc.includes(`--${k}`) && doc.includes(v), `--${k} ${v}`);
  for (const name of Object.keys(ui).filter((k) => typeof (ui as Record<string, unknown>)[k] === "function")) assert.ok(doc.includes(`${name}(`), `${name}() is documented`);
  assert.match(doc, /test\/design-system\.test\.ts/);
});
