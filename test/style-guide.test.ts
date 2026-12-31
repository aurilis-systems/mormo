import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db.js";
import { Pages, renderPage } from "../src/pages.js";
import { archivePage, briefBody, briefPage, saveBrief } from "../src/briefs.js";
import { reportPage, reportsArchivePage, saveReport } from "../src/reports.js";
import type { Report } from "../src/report-template.js";
import { renderApodPage } from "../src/apod.js";
import { STYLE_MARKER, UI_CSS } from "../src/ui/index.js";
import { instanceStyle, PUBLISH_RULES, publishStyleSection, styleProblems } from "../src/agent/publish-style.js";
import { systemPrompt } from "../src/agent/prompt.js";
import { SCENARIOS } from "../src/eval/scenarios.js";
import type { Config } from "../src/config.js";

// docs/style-guide.md: every document Mormo renders goes through one page shell and one
// stylesheet, and the writing rules ride in the system prompt. These checks render each renderer
// the guide lists and look for the shared stylesheet and nothing else that themes the page.

const root = fileURLToPath(new URL("../", import.meta.url));
const TZ = "America/New_York";

function setup() {
  const home = mkdtempSync(join(tmpdir(), "mormo-style-"));
  const db = openDb(home);
  const cfg = { home, timezone: TZ, pages: { base_url: "https://mormo.example" } } as unknown as Config;
  const pages = new Pages(cfg, () => ({}), undefined, new Map());
  return { home, db, pages };
}

/** The page has the shared stylesheet, one <style> only, and no inline style that sets a theme. */
function assertShared(name: string, html: string): void {
  assert.ok(html.includes(STYLE_MARKER), `${name}: has the shared stylesheet marker`);
  const styles = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]!);
  assert.equal(styles.length, 1, `${name}: one <style>, the shared one`);
  assert.ok(styles[0]!.startsWith(UI_CSS), `${name}: the <style> is UI_CSS`);
  // Page-specific CSS after it (a report's plot size) may lay things out, never theme them.
  assert.doesNotMatch(styles[0]!.slice(UI_CSS.length), /#[0-9a-f]{3,8}\b|color|background|font|border-radius|shadow|gradient/i, `${name}: extra CSS sets no theme`);
  assert.doesNotMatch(html, /\sstyle\s*=\s*["'][^"']*(?:color|background|font|border|shadow|radius|gradient)/i, `${name}: no inline theme styles`);
  assert.doesNotMatch(html, /\s(?:bgcolor|color|face)\s*=/i, `${name}: no presentational color attributes`);
}

const REPORT: Report = { kind: "other", title: "Test report", headline: "One line.", sections: [{ title: "Detail", text: "Body text." }] } as Report;
const STYLED_BRIEF = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>b</title><style>body{background:#f7f3ec;font-family:Georgia}</style></head>
<body style="background:#000"><h1 style="color:#c33">Friday</h1><p><font color="red" face="Georgia">Dentist</font> at <span style='font:12px x'>3pm</span></p>
<table bgcolor="#eee"><tr><td>a</td></tr></table><svg><style>text{fill:red}</style></svg><STYLE>p{color:red}</STYLE><style>never closed</body></html>`;

test("style guide: every renderer it lists uses the shared shell and stylesheet, with no other theme CSS", () => {
  const { home, db, pages } = setup();
  const md = "# Trip\n\n## Stay\n\n- Rental, until `Dec 28`\n\n| a | b |\n|---|---|\n| 1 | 2 |";

  // share_publish uploads exactly this (src/share.ts putPage); page_publish writes it to disk.
  assertShared("share_publish", renderPage("Trip", md, { public: true, iconBase: "https://share.example/m/icons/x/" }));
  const url = pages.publish("Trip", md);
  const file = readdirSync(join(home, "pages")).find((f) => url.endsWith(`/p/${f.replace(/\.html$/, "")}`))!;
  assertShared("page_publish", readFileSync(join(home, "pages", file), "utf8"));
  // The vault /v/ view: a markdown doc, and any other file as a code block (src/pages.ts).
  assertShared("vault doc view", renderPage("notes/a.md", "# a\n\ntext"));
  assertShared("vault file view", renderPage("notes/a.json", "```\n{}\n```"));

  const rid = saveReport(db, REPORT, Date.now());
  assertShared("report_publish", reportPage(pages, REPORT, Date.now(), TZ));
  assertShared("reports archive", reportsArchivePage(db, pages, TZ, new URLSearchParams(), Date.now()));
  assert.ok(rid > 0);

  saveBrief(db, { kind: "morning", title: "Friday", html: STYLED_BRIEF }, Date.now());
  assertShared("brief_publish", briefPage("Friday: dentist 3pm", STYLED_BRIEF, "/briefs?k=x", "07:00"));
  assertShared("briefs archive", archivePage(db, pages, TZ));
  // The portal serves the same brief, report and archive renderers under its own links.
  assertShared("portal brief", briefPage("Friday", "<p>x</p>", "/portal/briefs"));
  assertShared("apod page", renderApodPage({ data: { date: "2026-12-29", title: "Moon", explanation: "x", media_type: "image", hdurl: "https://assets.science.nasa.gov/a.jpg" }, imageSrc: "/apod/img/2026-12-29.jpg" }));
});

test("style guide: renderers have no CSS of their own in source", () => {
  for (const f of ["src/pages.ts", "src/briefs.ts", "src/reports.ts", "src/report-template.ts", "src/portal.ts", "src/share.ts", "src/apod.ts"]) {
    const src = readFileSync(join(root, f), "utf8");
    assert.ok(!/<style>[^<]*\{|font-family:|font:\s*\d/.test(src), `${f}: no stylesheet of its own`);
  }
});

test("style guide: a brief keeps its content and loses its own look", () => {
  const body = briefBody(STYLED_BRIEF);
  assert.match(body, /<h1>Friday<\/h1>/);
  assert.match(body, /Dentist<\/font> at <span>3pm<\/span>/);
  assert.match(body, /<table><tr><td>a<\/td><\/tr><\/table>/);
  assert.doesNotMatch(body, /<style|style=|bgcolor|color=|face=|<title|<head|<body|<html|<!doctype|<meta|f7f3ec|never closed/i);
  // Its own <h1> stands, so the shell adds none: the title shows once.
  assert.equal(briefPage("Friday: dentist", STYLED_BRIEF, "/b").match(/<h1/g)?.length, 1);
  assert.match(briefPage("Friday: dentist", "<p>x</p>", "/b"), /<h1>Friday: dentist<\/h1>/, "without one, the title is the heading");
  // Split tricks don't rebuild a style block, and a script goes too (the CSP blocks it anyway).
  assert.doesNotMatch(briefBody("<sty<style></style>le>p{color:red}</style><p>ok</p><script>x()</script>"), /<style|<script/i);
  // No body tag: what follows </head>; a bare fragment as is.
  assert.equal(briefBody("<head><title>t</title></head><p>a</p>"), "<p>a</p>");
  assert.equal(briefBody("<p>a</p>"), "<p>a</p>");
  // "style=" in the text, outside a tag, is the brief's words and stays.
  assert.match(briefBody("<p>the style = plain</p>"), /the style = plain/);
});

test("style guide: markdown tables scroll in their own box; public pages have no mormo line", () => {
  const html = renderPage("T", "| a |\n|---|\n| 1 |", { public: true });
  assert.match(html, /<div class="tw"><table>/);
  assert.doesNotMatch(html, /mormo<\/a> ·/);
  assert.match(html, /<meta http-equiv="Content-Security-Policy"/, "the public page still carries its own CSP");
  assert.equal(html.match(/name="robots"/g)?.length, 1);
});

test("style guide: the doc exists and says what the prompt says", () => {
  const doc = readFileSync(join(root, "docs/style-guide.md"), "utf8");
  for (const s of ["black on white", "system sans", "Mono only for numbers", "No cards, pills", "gradients", "Title shown once", "No decorative emoji", "✅ ⏳ ❌", "past or cancelled", '"Stay"', '"Flights home"', "Local times, with a date", "render_printout", "site_publish", "[style] file", "/*mormo-style*/", "test/style-guide.test.ts"])
    assert.ok(doc.toLowerCase().includes(s.toLowerCase()), `the guide covers ${s}`);
  assert.ok(STYLE_MARKER === "/*mormo-style*/" && UI_CSS.startsWith(STYLE_MARKER));
  for (const s of ["docs/style-guide.md", "share_publish", "page_publish", "report_publish", "brief_publish", "No emoji", "✅ ⏳ ❌", "title shows once", '"Stay"', "local, with the date", "render_printout", "site_publish"])
    assert.ok(PUBLISH_RULES.includes(s), `the prompt rules say ${s}`);
  assert.ok(PUBLISH_RULES.length < 1500, "kept short");
});

test("style guide: the rules are in the system prompt; an install's file extends them, and is optional", () => {
  const base = { timezone: TZ } as unknown as Config;
  assert.ok(systemPrompt(base, [], []).includes(PUBLISH_RULES), "the repo default stands alone");

  const vault = mkdtempSync(join(tmpdir(), "mormo-style-vault-"));
  writeFileSync(join(vault, "style.md"), "- Sign family pages \"love, H\".\n");
  const cfg = { ...base, vault: { path: vault }, style: { file: "style.md" } } as unknown as Config;
  assert.equal(instanceStyle(cfg), '- Sign family pages "love, H".');
  const p = systemPrompt(cfg, [], []);
  assert.ok(p.includes(PUBLISH_RULES) && p.indexOf(PUBLISH_RULES) < p.indexOf("love, H"), "after the repo's rules, extending them");
  assert.match(publishStyleSection(cfg), /This install's additions \(they extend the rules above\):\n- Sign family pages/);
  // Absolute paths work; a missing file leaves the default alone.
  assert.equal(instanceStyle({ style: { file: join(vault, "style.md") } } as unknown as Config), '- Sign family pages "love, H".');
  assert.equal(publishStyleSection({ vault: { path: vault }, style: { file: "missing.md" } } as unknown as Config), PUBLISH_RULES);
  assert.equal(instanceStyle({ vault: { path: vault }, style: { file: "" } } as unknown as Config), "");
});

test("style guide: the trip page check catches emoji headings, status marks and flown items", () => {
  const before = "## ✈️ Flights\n- ✅ Dec 20 JFK → MCO (flown)\n- ⏳ Dec 27 MCO → JFK\n## 🏡 Where we're staying\n<h2>🌴 Fun</h2>";
  const found = styleProblems(before);
  assert.ok(found.includes("emoji in heading: ✈️ Flights") && found.includes("emoji in heading: 🏡 Where we're staying") && found.includes("emoji in heading: 🌴 Fun"), found.join("; "));
  assert.ok(found.includes("status mark") && found.includes("past item marked flown/done"));
  const after = "## Flights home\n- Sun Dec 28, 14:10: MCO → JFK, Delta `DL 1234`, lands 16:55\n\n## Stay\n- Kissimmee rental, 123 Palm Way, until Dec 28. Checkout 10:00.\n\n## Day 2 #1";
  assert.deepEqual(styleProblems(after), [], "plain names, arrows, digits and # are fine");

  // The eval scenario that holds the model to it on a family trip page.
  const s = SCENARIOS.find((x) => x.name === "family-trip-page-style")!;
  assert.ok(s, "the eval scenario exists");
  const trace = (markdown: string) => ({ calls: [{ name: "share_publish", input: { title: "Florida trip", markdown } }] }) as never;
  const ok = (md: string) => s.checks.every((c) => c.ok(trace(md)));
  assert.equal(ok(after.replace("`DL 1234`", "`DL 2345`")), true);
  assert.equal(ok(before), false);
  assert.equal(ok("## Flights home\n- DL 2345\n\n## Disney\nCancelled."), false, "the cancelled day stays out");
});
