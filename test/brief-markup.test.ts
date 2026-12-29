import { test } from "node:test";
import assert from "node:assert/strict";
import { readAsText, repairBrief } from "../src/brief-markup.js";
import { briefBody } from "../src/briefs.js";
import { V2_BRIEF } from "./brief-fixture.js";

test("brief markup: stat text never runs together, with no CSS at all", () => {
  const text = readAsText(repairBrief(briefBody(V2_BRIEF)));
  for (const glued of ["next up10", "10:00atailscale", "mysafe hf1", "1.20417", "replies owed2", "01Needs", "02Today"]) assert.ok(!text.includes(glued), `"${glued}" in:\n${text}`);
  assert.match(text, /next up\n10:00a tailscale review/);
  assert.match(text, /mysafe hf\n1\.204 17% to liq/);
  assert.match(text, /01 Needs you/);
  assert.match(text, /02 Today/);
});

test("brief markup: stats become a dl, section numbers a span and a space", () => {
  const out = repairBrief(briefBody(V2_BRIEF));
  assert.match(out, /<dl class="strip figures"><div><dt>next up<\/dt> <dd>10:00a <small>tailscale review<\/small><\/dd><\/div>/);
  assert.match(out, /<div><dt>replies owed<\/dt> <dd>2<\/dd><\/div><\/dl>/, "a stat without a note");
  assert.match(out, /<h2><span class="n">01<\/span> Needs you<\/h2>/);
  assert.match(out, /<h2><span class="n">02<\/span> Today<\/h2>/);
  assert.match(out, /<h2><span class="n">03<\/span> Alerts<\/h2>/);
});

test("brief markup: sections, checklist, timeline, status words and lede for the themes", () => {
  const out = repairBrief(briefBody(V2_BRIEF));
  assert.match(out, /<p class="dek lede">/);
  assert.match(out, /<section class="s-needs-you"><h2>/);
  assert.match(out, /<section class="s-fleet">/);
  assert.match(out, /<ul class="todo"><li>Reply to Sam about the lease <span class="tag due">due today<\/span><\/li>/);
  assert.match(out, /<ul class="timeline"><li><time>10:00a<\/time> tailscale review<\/li><li><b class="t">1:30p<\/b> dentist<\/li><\/ul>/);
  assert.match(out, /<td class="st ok">ok<\/td>/);
  assert.match(out, /<td class="st bad">down<\/td>/);
});

test("brief markup: repairing twice changes nothing, and plain briefs keep their words", () => {
  const once = repairBrief(briefBody(V2_BRIEF));
  assert.equal(repairBrief(once), once);
  const plain = "<h1>Friday</h1><p>Dentist at <b>3pm</b>, then <a href=\"https://x.test/a?b=1&amp;c\">the list</a>.</p><h2>3 replies owed</h2><ul><li>Sam</li></ul>";
  const out = repairBrief(plain);
  assert.match(out, /Dentist at <b>3pm<\/b>, then <a href="https:\/\/x.test\/a\?b=1&amp;c">the list<\/a>\./, "inline text untouched");
  assert.match(out, /<h2>3 replies owed<\/h2>/, "a count in a title isn't a section number");
  assert.equal(readAsText(out).replace(/\s+/g, " "), readAsText(plain).replace(/\s+/g, " "));
});

test("brief markup: broken markup degrades to the same text", () => {
  for (const html of ["<div><span>a</span><span>b", "</span>x<p>y", "<ul><li>one<li>two</ul>", "<!-- c --><pre><b>x</b></pre>", "<p>a < b and c > d</p>"]) {
    const out = repairBrief(html);
    assert.equal(readAsText(out).replace(/\s+/g, ""), readAsText(html).replace(/\s+/g, ""), html);
  }
  assert.match(repairBrief("<pre>  <span>x</span>y</pre>"), /<pre>  <span>x<\/span>y<\/pre>/, "pre content is left alone");
});
