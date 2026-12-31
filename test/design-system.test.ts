import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as ui from "../src/ui/index.js";

// The design system (src/ui, docs/design-system.md): one stylesheet and one set of render helpers
// for every private page, a plain document the way rendered markdown looks. These checks keep
// pages from growing their own colors again, pin the rules the owner set (black on white, no
// accents, full text that wraps, no sideways scroll), and keep the doc in step with the code.

const root = fileURLToPath(new URL("../", import.meta.url));
const HEX = /(?<![\w&])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g;
const PAGES = ["src/app.ts", "src/ops.ts", "src/briefs.ts", "src/changes.ts", "src/activity.ts", "src/report-template.ts", "src/reports.ts", "src/pages.ts"];

/**
 * Files that still carry colors of their own, each for a reason. Out of scope for the design
 * system: model-written brief and report HTML, public pages, images. The rest haven't moved yet;
 * take a file off this list when it moves onto src/ui.
 */
const NOT_ON_UI: Record<string, string> = {
  "src/status-page.ts": "the public status page (out of scope: public)",
  "src/render.ts": "text rendered as SVG images, not a page",
  "src/bot/qr.ts": "a QR code: black on white to scan",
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
  for (const f of PAGES) {
    const src = readFileSync(join(root, f), "utf8");
    assert.match(src, /from "\.\/ui\/index\.js"/, `${f} imports src/ui`);
    assert.doesNotMatch(src, /<!DOCTYPE html>/, `${f} builds its page with ui.page(), not its own shell`);
  }
});

test("design system: nothing left of the old look in the pages", () => {
  for (const f of PAGES) {
    const src = readFileSync(join(root, f), "utf8");
    assert.doesNotMatch(src, /ui\.(pill|toneOf|sectionHead|stats)\b|PHONE_MAX/, `${f}: an old helper`);
    assert.doesNotMatch(src, /class="(row|pill|chips?|stats|sec|kv|tbl|pager|foot|top|unk|flag|c-\w+)\b/, `${f}: an old class`);
    assert.doesNotMatch(src, /var\(--(card|acc|ok|warn)\)|border-radius|box-shadow|gradient|text-overflow|text-transform/, `${f}: color or decoration`);
  }
});

test("design system: black on white, a plain dark version, one grey, blue links, red only for errors, green and amber only for status", () => {
  assert.deepEqual(Object.keys(ui.TOKENS.light), ["bg", "ink", "mute", "rule", "link", "bad", "ok", "warn"]);
  assert.deepEqual(Object.keys(ui.TOKENS.dark), Object.keys(ui.TOKENS.light));
  assert.equal(ui.TOKENS.light.bg, "#ffffff");
  assert.equal(ui.TOKENS.light.ink, "#000000");
  const css = ui.UI_CSS;
  assert.match(css, /:root\{--bg:#ffffff;--ink:#000000;--mute:#666666;--rule:#cccccc;--link:#0645ad;--bad:#c00000;/);
  assert.match(css, /prefers-color-scheme:dark\)\{:root\{--bg:#111111;--ink:#dddddd;--mute:#999999;--rule:#444444;--link:#8ab4f8;--bad:#ff7b72;--ok:#3fb950;--warn:#d29922\}\}/);
  assert.match(css, /(^|\})a\{color:var\(--link\);text-decoration:underline\}/m);
  assert.match(css, /\.err\{color:var\(--bad\)\}/);
  assert.equal(css.match(/var\(--bad\)/g)!.length, 1, "red is used for .err and nothing else");
  assert.match(css, /\.st-ok\{color:var\(--ok\)\}\.st-warn\{color:var\(--warn\)\}/);
  assert.equal(css.match(/var\(--(ok|warn)\)/g)!.length, 3, "green and amber only for a status word, and the nav's count of what waits");
  // Colors come only from the tokens: no hex past the two :root blocks.
  assert.equal(css.split("\n").filter((l) => new RegExp(HEX.source).test(l) && !l.startsWith(":root") && !l.startsWith("@media(prefers-color-scheme:dark)")).length, 0);
  assert.doesNotMatch(css, /border-radius|box-shadow|background:(?!var\(--bg\))|text-transform|letter-spacing/, "no boxes, shadows, fills or label styling");
});

test("design system: system sans at 16px, one 760px column, Berkeley Mono only for labels, code and numbers", () => {
  const css = ui.UI_CSS;
  assert.match(css, /body\{[^}]*font:16px\/1\.5 var\(--sans\)/);
  assert.match(css, /--sans:-apple-system,system-ui/);
  assert.match(css, /\.wrap\{max-width:760px/);
  assert.match(css, /--lm:"Berkeley Mono",ui-monospace/, "the device's mono when the font isn't loaded");
  assert.match(css, /code,pre,\.mono,td\.r\{font-family:var\(--lm\)\}/);
  assert.deepEqual([...css.matchAll(/([^}\n]+)\{[^}]*font-family:var\(--lm\)/g)].map((m) => m[1]), [".meta", "nav", "code,pre,.mono,td.r"], "labels, the nav, code and numbers; nothing else");
});

test("design system: everything wraps; only tables and logs scroll, in their own box", () => {
  const css = ui.UI_CSS;
  assert.doesNotMatch(css, /text-overflow|white-space:nowrap;overflow:hidden/, "nothing is cut with …");
  assert.match(css, /body\{[^}]*overflow-wrap:anywhere/, "long strings break instead of widening the page");
  assert.match(css, /\.tw\{overflow-x:auto/);
  assert.match(css, /pre\{[^}]*white-space:pre-wrap/);
  assert.match(ui.table(["a"], [["b"]]), /^<div class="tw"><table>/);
});

test("design system: rows, key-values, tables, links and the empty state, as markdown renders them", () => {
  assert.equal(ui.heading("Loops"), "<h2>Loops</h2>", "a plain h2, no number");
  assert.equal(ui.heading("Host", "checked 3m ago"), `<h2>Host</h2><p class="meta">checked 3m ago</p>`);
  assert.equal(ui.heading("<x>"), "<h2>&#60;x&#62;</h2>", "the label is escaped");

  assert.equal(ui.row({ title: "a", meta: "b" }), `a <span class="meta">— b</span>`);
  assert.equal(ui.row({ title: "a", meta: "", detail: "" }), "a", "empty meta and detail are left out");
  assert.equal(ui.row({ title: "a", detail: "d", error: "boom" }), `a<br><span class="meta">d</span><br><span class="err">boom</span>`);
  assert.equal(ui.row({ title: "a", href: "/x?a=1&b=2" }), `<a href="/x?a=1&#38;b=2">a</a>`, "the title is the link");
  assert.equal(ui.rows([{ title: "a" }, { title: "b" }]), "<ul><li>a</li><li>b</li></ul>");
  assert.equal(ui.rows([], "nothing waiting"), `<p class="meta">nothing waiting</p>`);

  assert.equal(ui.kv([["vpn", "up"], ["disk", ""], ["eta", undefined]]), `<ul><li>vpn: up</li></ul>`, "empty values are hidden");
  assert.equal(ui.kv([["disk", ""]]), "");

  assert.equal(ui.table(["", ""], [["a", "1"]]), `<div class="tw"><table><tbody><tr><td>a</td><td>1</td></tr></tbody></table></div>`, "blank headers: no header row");
  const t = ui.table(["kind", "usd"], [["owner", "$1"], ["bg", ""]], { right: [1] });
  assert.equal(t, `<div class="tw"><table><thead><tr><th>kind</th><th class="r">usd</th></tr></thead><tbody><tr><td>owner</td><td class="r">$1</td></tr><tr><td>bg</td><td class="r"></td></tr></tbody></table></div>`);
  assert.equal(ui.table(["a"], [], {}, "none yet"), `<p class="meta">none yet</p>`);

  assert.equal(ui.links([{ label: "a", href: "/a" }, { label: "b", href: "/b", current: true }, { label: "c <", href: "?x=1&y", title: "Remove" }]), `<a href="/a">a</a> · <b aria-current="page">b</b> · <a href="?x=1&#38;y" title="Remove">c &#60;</a>`);
  assert.equal(ui.footer(["<a href=\"/\">home</a>", "", "page 1"]), `<hr><footer class="meta"><a href="/">home</a> · page 1</footer>`);
  assert.equal(ui.footer([""]), "");

  assert.equal(ui.ago(Date.now() - 6000, Date.now()), "6s ago");
  assert.equal(ui.ago(Date.now() + 10 * 3600_000, Date.now()), "in 10h");
  assert.equal(ui.ago(null, Date.now()), "");
});

test("design system: the page shell, a text line of links on top only when signed in", () => {
  const p = ui.page({ title: "T <1>", body: "<p>x</p>", refresh: 5, lede: "now", topRight: `<a href="?p">pause</a>`, footer: ui.footer(["<a href=\"/\">home</a>"]) });
  assert.match(p, /<title>T &#60;1&#62;<\/title>/);
  assert.match(p, /<meta http-equiv="refresh" content="5">/);
  assert.match(p, /<div class="wrap"><p class="meta"><a href="\/">mormo<\/a> · t &#60;1&#62;<\/p>\n<h1>T &#60;1&#62;<\/h1><p class="meta">now · <a href="\?p">pause<\/a><\/p>\n<p>x<\/p><hr><footer/);
  assert.doesNotMatch(p, /<nav/);
  assert.doesNotMatch(p, /<script/i, "pages stay script-free");
  const items = [
    { key: "home", label: "home", path: "/" },
    { key: "inbox", label: "inbox", path: "/app/inbox", count: 2 },
    { key: "ops", label: "ops", path: "/app/ops", count: 0 },
  ];
  const signedIn = ui.page({ title: "Ops", body: "", nav: { items, current: "ops" } });
  assert.match(signedIn, /<nav aria-label="sections"><a href="\/">home<\/a>.*<a href="\/app\/ops" aria-current="page">ops.*<\/nav>\n<h1>Ops<\/h1>/, "the section it's in, still a link back up");
  assert.match(signedIn, /<span data-count="inbox"[^>]*>2<\/span>/, "what waits there");
  assert.match(signedIn, /<span data-count="ops"[^>]* hidden>/, "nothing waiting: no number");
  const inside = ui.page({ title: "Log", body: "", nav: { items, current: "ops", tabs: [{ key: "now", label: "now", path: "/app/ops" }, { key: "log", label: "log", path: "/app/ops/log" }], tab: "log" } });
  assert.match(inside, /<nav aria-label="tabs"><a href="\/app\/ops">now<\/a><a href="\/app\/ops\/log" aria-current="page">log<\/a><\/nav>/);
  assert.doesNotMatch(signedIn, /mormo<\/a> ·/, "the nav replaces the mormo line");
});

test("design system: the back link is plain text in normal flow, in our column, blue in light and dark", () => {
  const a = ui.backLink("/briefs?k=a&b", "← all briefs");
  // Its own line: a block first, then nothing after the link, so the page follows below it.
  assert.match(a, /^<style>[^<]*<\/style><div style="display:block;[^"]*"><a class="mormo-back" href="\/briefs\?k=a&#38;b" style="[^"]*">← all briefs<\/a><\/div>$/);
  assert.match(a, /<div style="[^"]*max-width:760px;margin:0 auto;padding:8px 16px;text-align:left;/, "the same column as our pages");
  assert.match(a, /position:static/);
  assert.doesNotMatch(a, /position:(fixed|absolute|sticky)|z-index|top:/, "never laid over the page");
  assert.doesNotMatch(a, /background:#|border:1px|border-radius|rgba/, "no box");
  assert.match(a, /<a [^>]*style="[^"]*color:#0969da;[^"]*font:13px\/1\.5 -apple-system,system-ui,/, "small system-font text, light blue inline");
  assert.match(a, /<style>a\.mormo-back\{color:#0969da!important\}@media\(prefers-color-scheme:dark\)\{a\.mormo-back\{color:#4493f8!important\}\}<\/style>/);
  assert.doesNotMatch(a, /<script/i);
});

test("docs/design-system.md: names every token and every helper", () => {
  const doc = readFileSync(join(root, "docs/design-system.md"), "utf8");
  for (const [k, v] of [...Object.entries(ui.TOKENS.light), ...Object.entries(ui.TOKENS.dark)]) assert.ok(doc.includes(`--${k}`) && doc.includes(v), `--${k} ${v}`);
  for (const name of Object.keys(ui).filter((k) => typeof (ui as Record<string, unknown>)[k] === "function")) assert.ok(doc.includes(`${name}(`), `${name}() is documented`);
  assert.match(doc, /test\/design-system\.test\.ts/);
});
