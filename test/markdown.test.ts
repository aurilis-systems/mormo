import { test } from "node:test";
import assert from "node:assert/strict";
import { forPlainChannel, parse, parseOwn, plain, safeHref, shortLabel, type Block } from "../src/markdown.js";
import { web } from "../src/web.js";
import { approvalMessage } from "../src/agent/agent.js";
import { SignalChannel } from "../src/channels/signal.js";
import { noteFor } from "../src/push.js";

const BASE = "https://mormo.example.ts.net";

// ── A stand-in document, enough for serialised as HTML so tests can read it ──

interface FakeNode {
  tag?: string;
  text?: string;
  kids: FakeNode[];
  attrs: Record<string, string>;
}
function fakeDocument() {
  const node = (tag?: string): FakeNode & Record<string, unknown> => {
    const n: FakeNode & Record<string, unknown> = { tag, kids: [], attrs: {} };
    n.append = (...xs: (FakeNode | string)[]) => {
      for (const x of xs) n.kids.push(typeof x === "string" ? { text: x, kids: [], attrs: {} } : x);
    };
    for (const a of ["href", "target", "rel", "title", "className", "start"])
      Object.defineProperty(n, a, { set: (v: unknown) => void (n.attrs[a === "className" ? "class" : a] = String(v)), get: () => n.attrs[a] });
    Object.defineProperty(n, "textContent", { set: (v: string) => void (n.kids = [{ text: v, kids: [], attrs: {} }]) });
    return n;
  };
  return { createElement: (t: string) => node(t), createDocumentFragment: () => node(), createTextNode: (t: string) => ({ text: t, kids: [], attrs: {} }) };
}
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function html(n: FakeNode): string {
  if (n.text !== undefined) return esc(n.text);
  const inner = n.kids.map(html).join("");
  if (!n.tag) return inner;
  const attrs = Object.entries(n.attrs).map(([k, v]) => ` ${k}="${esc(v)}"`).join("");
  return n.tag === "br" ? "<br>" : `<${n.tag}${attrs}>${inner}</${n.tag}>`;
}
/** A reply as the panel would build it, as HTML. */
function rendered(md: string, base = BASE): string {
  const doc = fakeDocument();
  const draw = new Function("document", `${web("markdown.js")}\nreturn mdDoc;`)(doc) as (b: Block[]) => FakeNode;
  return html(draw(JSON.parse(JSON.stringify(parse(md, base)))));
}

// ── Rendering in the app ──

test("markdown: lists, bold, italic, code, quotes and tables render as elements", () => {
  const out = rendered("Two picks for **Friday**:\n- **DL 123**, $420\n- UA 9, _nonstop_\n  - bags extra\n\n1. first\n2. second\n\n3. third");
  assert.match(out, /<p>Two picks for <strong>Friday<\/strong>:<\/p>/);
  assert.match(out, /<ul><li><p><strong>DL 123<\/strong>, \$420<\/p><\/li><li><p>UA 9, <em>nonstop<\/em><\/p><ul><li><p>bags extra<\/p><\/li><\/ul><\/li><\/ul>/);
  assert.match(out, /<ol><li><p>first<\/p><\/li><li><p>second<\/p><\/li><li><p>third<\/p><\/li><\/ol>/);
  assert.match(rendered("4. four\n5. five"), /<ol start="4">/);
  assert.match(rendered("Run `npm test` then:\n```\nnpm run eval -- *all*\n```"), /<p>Run <code>npm test<\/code> then:<\/p><div class="cb"><button class="cp" title="Copy code">Copy<\/button><pre><code>npm run eval -- \*all\*<\/code><\/pre><\/div>/);
  assert.match(rendered("> quoted **line**"), /<blockquote><p>quoted <strong>line<\/strong><\/p><\/blockquote>/);
  assert.equal(
    rendered("| Fare | Price |\n|---|--:|\n| Main | **$420** |\n| Comfort+ | $510 |"),
    '<div class="md"><div class="tw"><table><thead><tr><th>Fare</th><th>Price</th></tr></thead><tbody><tr><td>Main</td><td><strong>$420</strong></td></tr><tr><td>Comfort+</td><td>$510</td></tr></tbody></table></div></div>',
  );
  // Chat text: one newline is a line break; a heading is just a bold line.
  assert.match(rendered("line one\nline two"), /<p>line one<br>line two<\/p>/);
  assert.match(rendered("## Not a header"), /<p><strong>Not a header<\/strong><\/p>/);
  // Underscores and asterisks inside words are left alone.
  assert.match(rendered("use page_publish, not share_publish; 2*3*4"), /<p>use page_publish, not share_publish; 2\*3\*4<\/p>/);
});

test("markdown: links are tappable with a short label; Mormo's own pages are cards", () => {
  const out = rendered("Book it: [DL 123 Main, $420](https://www.delta.com/flight?id=1&fare=main)\nOr https://www.google.com/travel/flights/booking?tfs=CBwQAhooEgoyMDI2LTEyLTIwagcIARIDSkZLcgcIARIDTUNP_long.");
  assert.match(out, /<a href="https:\/\/www\.delta\.com\/flight\?id=1&amp;fare=main" target="_blank" rel="noopener noreferrer" title="[^"]+">DL 123 Main, \$420<\/a>/);
  assert.match(out, />google\.com\/travel\/flights\/booking<\/a>\.<\/p>/, "a bare link shows host and path, not the whole URL");
  const card = rendered(`Here's the forecast.\n[Weather, New York](${BASE}/reports/12?k=abc)\n${BASE}/v/notes/trip.md?k=x`);
  assert.match(card, /<p>Here's the forecast\.<\/p><a class="card" href="[^"]+\/reports\/12\?k=abc" target="_blank" rel="noopener noreferrer"><span class="ct">Weather, New York<\/span><span class="cl">Report · Report 12<\/span><\/a>/);
  assert.match(card, /<span class="ct">notes\/trip\.md<\/span><span class="cl">Vault doc · mormo\.example\.ts\.net<\/span><\/a>/);
  // A link in a sentence stays a link; another host's link is never a card.
  assert.doesNotMatch(rendered(`see [the report](${BASE}/reports/12?k=abc) for more`), /card/);
  assert.doesNotMatch(rendered("[x](https://evil.example/reports/12)"), /card/);
  assert.equal(shortLabel("https://www.example.com/a/very/long/path/that/goes/on/and/on/forever"), "example.com/a/very/long/path/that/goes/…");
});

// ── Safety ──

test("markdown: HTML, scripts and javascript: or data: links render inert", () => {
  const attacks = [
    "<script>alert(1)</script>",
    '<img src=x onerror="alert(1)">',
    "[tap me](javascript:alert(document.cookie))",
    "[tap me](JaVaScRiPt:alert(1))",
    "[tap me](java\tscript:alert(1))",
    "[tap me](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
    "[tap me](vbscript:msgbox(1))",
    "<javascript:alert(1)>",
    "![pic](https://tracker.example/pixel.gif)",
    "**<b onclick=alert(1)>bold</b>**",
    "| <script>x</script> | b |\n|---|---|\n| [y](javascript:alert(1)) | <iframe src=//evil> |",
    "```\n</code></pre><script>alert(1)</script>\n```",
    `[card](${BASE}/reports/1?k=" onmouseover="alert(1))`,
  ];
  for (const a of attacks) {
    const out = rendered(a);
    // Every tag in the output is one the renderer makes; nothing from the text became markup.
    for (const m of out.matchAll(/<\/?([a-z0-9]+)/g)) assert.ok(["div", "p", "strong", "em", "code", "pre", "button", "a", "ul", "ol", "li", "blockquote", "table", "thead", "tbody", "tr", "th", "td", "br", "span"].includes(m[1]!), `${a}: made <${m[1]}>`);
    for (const m of out.matchAll(/ href="([^"]*)"/g)) assert.match(m[1]!, /^(https?:|mailto:)/, `${a}: live href ${m[1]}`);
    // And every attribute is one it sets.
    for (const tag of out.matchAll(/<[a-z]+((?: [a-z]+="[^"]*")*)>/g))
      for (const at of tag[1]!.matchAll(/ ([a-z]+)=/g)) assert.ok(["class", "href", "target", "rel", "title", "start"].includes(at[1]!), `${a}: attribute ${at[1]}`);
    assert.doesNotMatch(out, /<img|<script|<iframe/i, a);
  }
  assert.match(rendered("<script>alert(1)</script>"), /<p>&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/p>/, "HTML shows as the text it is");
  assert.match(rendered("![pic](https://tracker.example/pixel.gif)"), /<a href="https:\/\/tracker\.example\/pixel\.gif"[^>]*>pic<\/a>/, "an image is only a link to it");
  for (const bad of ["javascript:alert(1)", "data:text/html,x", " javascript:x", "java\nscript:x", "file:///etc/passwd", "/relative"]) assert.equal(safeHref(bad), undefined, bad);
});

test("markdown: the browser renderer rechecks every href, even in a tampered tree", () => {
  const doc = fakeDocument();
  const draw = new Function("document", `${web("markdown.js")}\nreturn mdDoc;`)(doc) as (b: unknown[]) => FakeNode;
  const out = html(draw([
    { t: "p", c: [{ t: "a", href: "javascript:alert(1)", c: [{ t: "text", v: "x" }] }, { t: "text", v: "<b>y</b>" }] },
    { t: "card", href: "data:text/html,x", title: "t", line: "l" },
    { t: "script", v: "alert(1)" },
  ]));
  assert.doesNotMatch(out, /href=|<b>|<script/);
  // A language tag outside the list never becomes a class.
  assert.doesNotMatch(html(draw([{ t: "pre", v: "x", lang: 'x" onclick="alert(1)' }])), /lang-|onclick/);
});

// ── The owner's messages ──

/** The owner's message as the panel builds it, with the stand-in clipboard its Copy buttons write to. */
function ownRendered(text: string): { out: string; root: FakeNode; copied: string[] } {
  const copied: string[] = [];
  const nav = { clipboard: { writeText: (v: string) => (copied.push(v), Promise.resolve()) } };
  const draw = new Function("document", "navigator", "setTimeout", `${web("markdown.js")}\nreturn mdDoc;`)(fakeDocument(), nav, () => 0) as (b: Block[]) => FakeNode;
  const root = draw(JSON.parse(JSON.stringify(parseOwn(text))));
  return { out: html(root), root, copied };
}
const find = (n: FakeNode, tag: string): FakeNode[] => [...(n.tag === tag ? [n] : []), ...n.kids.flatMap((k) => find(k, tag))];

test("owner messages: a fence is a code block that keeps its whitespace, and Copy gives back the exact text", () => {
  const output = "PASS  ledger\n\tFAIL  shipped    (2 of 3)\n  ok    total:   41";
  const { out, root, copied } = ownRendered(`verify output:\n\`\`\`console\n${output}\n\`\`\`\nlooks off?`);
  assert.equal(out, `<div class="md"><p>verify output:</p><div class="cb"><button class="cp" title="Copy code">Copy</button><pre><code class="lang-console">${output}</code></pre></div><p>looks off?</p></div>`);
  (find(root, "button")[0] as unknown as { onclick: () => void }).onclick();
  assert.deepEqual(copied, [output]);
  assert.deepEqual(parseOwn("~~~\na  b\n~~~"), [{ t: "pre", v: "a  b" }], "~~~ fences too");
  assert.deepEqual(parseOwn("```weird-lang\nx\n```"), [{ t: "pre", v: "x" }], "an unknown tag is dropped");
});

test("owner messages: an unclosed fence runs to the end, with no stray backticks", () => {
  assert.deepEqual(parseOwn("see:\n```\n  a   1\n  b  22"), [{ t: "p", c: [{ t: "text", v: "see:" }] }, { t: "pre", v: "  a   1\n  b  22" }]);
  // The closing fence pasted onto the last line still closes it.
  assert.deepEqual(parseOwn("```\nok   3\ndone```"), [{ t: "pre", v: "ok   3\ndone" }]);
});

test("owner messages: inline code is code; *, #, lists and indents stay as typed; HTML stays text", () => {
  assert.equal(ownRendered("run `npm test` now").out, '<div class="md"><p>run <code>npm test</code> now</p></div>');
  assert.equal(ownRendered("```ls```").out, '<div class="md"><p><code>ls</code></p></div>', "triple backticks on one line are inline code");
  const typed = "# not a heading\n- not a list\n*not italic* and 2*3\n    not code";
  assert.equal(ownRendered(`${typed}\n\`x\``).out, `<div class="md"><p># not a heading<br>- not a list<br>*not italic* and 2*3<br>    not code<br><code>x</code></p></div>`);
  const { out } = ownRendered("```html\n</code></pre><script>alert(1)</script>\n```\n<img src=x onerror=alert(1)> `<b>`");
  assert.doesNotMatch(out, /<script|<img|<b>/);
  assert.match(out, /<code class="lang-html">&lt;\/code&gt;&lt;\/pre&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/code>/);
  // Links in code are never made live; outside code, https links work as they did.
  assert.doesNotMatch(ownRendered("```\nhttps://example.com/x\n```").out, /<a /);
  assert.match(ownRendered("`a` https://example.com/x").out, /<a href="https:\/\/example\.com\/x"[^>]*>https:\/\/example\.com\/x<\/a>/);
});

// ── Signal: today's output, unchanged ──

// Replies as Mormo writes them today (plain text, "- " bullets, links alone on their line),
// approval requests and alerts. Signal must get every one of them byte for byte.
const TODAY = [
  "Done: dentist moved to 2026-12-31 15:00 UTC (10:00 New York, local), 1 hour, on Personal.",
  "Two flights fit:\n- DL 123, JFK 08:00 → MCO 10:51, $420 Main\n- UA 9, EWR 09:15 → MCO 12:05, $389 Basic\n\nI'd take DL 123: nonstop, bag included.\n\nDelta Main, $420\nhttps://www.delta.com/flight-search/book-a-flight?tripType=ONE_WAY&fromCity=JFK&toCity=MCO\n\nGoogle Flights\nhttps://www.google.com/travel/flights/booking?tfs=CBwQAhoo_EgoyMDI2LTEyLTIw",
  "Weather for tomorrow is up.\nhttps://mormo.example.ts.net/reports/41?k=Zx_9-aB",
  "1. Pay the IRS notice (due 2027-01-15)\n2. Reply to Mira about Thursday\n3. Renew the domain",
  "ETH is $3,412 (+2.1% today), BTC $97,800 (-0.4%). Health factor on mysafe.eth: 1.82.",
  "+ 5% since Monday, and 2*3 = 6. Call it a win.",
  "brief_publish and page_publish both take markdown; expires_in_days is optional.",
  "⏰ Call the bank about the wire",
  "🔁 Morning check\nNothing new in the inbox since 07:00.",
  approvalMessage("K7FA", [{ summary: "Send email to bob@example.com: \"Re: *urgent* invoice_2026\"" }], new Date(Date.now() + 3600_000).toISOString()),
  approvalMessage("K7FA", [{ summary: "Transfer 1 ETH to coinbase" }, { summary: "Book hotel **Ritz**", note: "⚖️ check terms" }]),
  "🚨 URGENT #12 (wallets)\nmysafe.eth sent 2.5 ETH to 0x9f3c…41aa\nExecuted Safe transaction, nonce 41.",
  "Here it is.\n\n— — —\n✓ Saved note: *pin* is 4 digits_long",
];

test("markdown: Signal gets today's plain replies, approvals and alerts unchanged (snapshots)", () => {
  for (const t of TODAY) assert.equal(forPlainChannel(t), t);
});

test("markdown: Signal gets a markdown reply flattened to today's plain form", () => {
  const cases: [string, string][] = [
    ["Two picks for **Friday**:\n* **DL 123**, $420\n* UA 9, _nonstop_", "Two picks for Friday:\n- DL 123, $420\n- UA 9, nonstop"],
    ["Book it: [Delta Main, $420](https://www.delta.com/x?y=1).", "Book it: Delta Main, $420.\nhttps://www.delta.com/x?y=1"],
    ["- [DL 123 Main](https://delta.com/a) or [UA 9](https://united.com/b) today", "- DL 123 Main\nhttps://delta.com/a\nor UA 9\nhttps://united.com/b\ntoday"],
    ["[https://example.com/x](https://example.com/x)", "https://example.com/x"],
    ["Run `npm test`:\n```sh\nnpm run eval\n```\n> quoted", "Run npm test:\nnpm run eval\nquoted"],
    ["| Fare | Price |\n|---|---|\n| Main | **$420** |\n| Basic | $389 |", "Fare · Price\nMain · $420\nBasic · $389"],
    ["## Summary\n1. **one**\n2. two", "Summary\n1. one\n2. two"],
    ["Escaped \\*stars\\* stay", "Escaped *stars* stay"],
  ];
  for (const [md, want] of cases) assert.equal(forPlainChannel(md), want, md);
  // No markup characters survive a typical reply.
  const flat = plain("**Total:** $1,204\n- *Hotel*: [Ritz](https://ritz.example/b) `#88`\n\n| a | b |\n|---|---|\n| 1 | 2 |");
  assert.doesNotMatch(flat, /\*\*|`|\]\(|\|/);
});

test("markdown: the Signal adapter sends the flattened text; today's replies byte for byte", async () => {
  const sent: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    sent.push((JSON.parse(String(init?.body)) as { params: { message: string } }).params.message);
    return new Response(JSON.stringify({ result: {} }));
  }) as typeof fetch;
  try {
    const sig = new SignalChannel({ rpcUrl: "http://127.0.0.1:8080", dataDir: "/tmp", account: "+10000000000", allowedNumbers: [], allowedUuids: ["u-1"] });
    await sig.send("**Booked**: [Ritz, $310](https://ritz.example/b)\n* refundable");
    for (const t of TODAY) await sig.send(t);
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(sent, ["Booked: Ritz, $310\nhttps://ritz.example/b\n- refundable", ...TODAY]);
});

test("markdown: a push preview shows text, not markup", () => {
  assert.equal(noteFor("**Booked** the _Ritz_ for `2` nights", "reply").body, "Booked the Ritz for 2 nights");
});

test("markdown: a reply's notices go to Signal as code wrote them", () => {
  assert.equal(forPlainChannel("**Booked.**\n\n— — —\n✓ **literal** note"), "Booked.\n\n— — —\n✓ **literal** note");
});
