// A brief's HTML, after briefBody() has taken its own styles off, made to read right with no CSS
// at all and given the few hooks the brief themes (src/ui/brief-themes.ts) style. The model's
// markup was laid out by its own stylesheet: label, value and note of a stat were sibling spans
// that its CSS stacked, and a section number sat in a span its CSS floated. Without that CSS they
// ran together ("next up10:00atailscale review", "01Needs you"). So, on a small tree of the
// fragment:
//
// - a group of short label/value(/note) items becomes <dl class="figures">, each item
//   <div><dt>label</dt><dd>value <small>note</small></dd></div>;
// - a heading's leading number becomes <span class="n">01</span> and a space before the title;
// - h2s and what follows each become <section class="s-<slug>"> ("s-needs-you");
// - the first list under "Needs you" gets class todo, a list of times gets class timeline with
//   each time in <time>, a lone status word ("ok", "down") gets class st plus ok, warn or bad,
//   and an opening paragraph before any section gets class lede;
// - last, a space goes wherever two boxes (or a box and a word) would still touch.
//
// Only structure and class names change: text, links and the order of things stay as written.
// The parser is small and forgiving rather than a full HTML5 one: tags it can't match are kept
// as they were, so a broken brief degrades to what briefBody() alone would have shown.

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
// Raw text elements: their content isn't markup. briefBody() removes style and script already.
const RAW = new Set(["textarea", "title", "xmp", "plaintext"]);
// Elements a model's CSS turns into boxes. Two of these side by side, or one beside a word, were
// apart on the styled page, so they must not touch here. Any element with a class counts too.
const BOXES = new Set(["span", "small", "div", "p", "dt", "dd", "time", "data", "label", "section", "article", "header", "footer", "aside", "li", "h1", "h2", "h3", "h4", "h5", "h6", "figure", "figcaption", "output", "td", "th"]);
const BLOCKS = new Set(["div", "p", "ul", "ol", "dl", "table", "section", "article", "header", "footer", "aside", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "figure", "hr", "br"]);

interface El {
  t: "el";
  name: string;
  attrs: string;
  kids: Node[];
}
interface Text {
  t: "text";
  s: string;
}
type Node = El | Text;

const TOKEN = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<\/([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;

function parse(html: string): El {
  const root: El = { t: "el", name: "#root", attrs: "", kids: [] };
  const stack: El[] = [root];
  let at = 0;
  const text = (s: string) => s && stack.at(-1)!.kids.push({ t: "text", s });
  TOKEN.lastIndex = 0;
  for (let m; (m = TOKEN.exec(html)); ) {
    text(html.slice(at, m.index));
    at = m.index + m[0].length;
    const [all, close, open, attrs, selfClose] = m;
    if (close) {
      const name = close.toLowerCase();
      const i = stack.findLastIndex((e) => e.name === name);
      if (i > 0) stack.length = i;
      else text(all); // a stray closer stays as it was
    } else if (open) {
      const name = open.toLowerCase();
      // A new <li>, <dt>/<dd>, <p> or table cell ends an open one of its kind, as a browser would.
      const top = stack.at(-1)!;
      if ((name === "li" && top.name === "li") || ((name === "dt" || name === "dd") && (top.name === "dt" || top.name === "dd")) || (name === "p" && top.name === "p") || ((name === "td" || name === "th") && (top.name === "td" || top.name === "th")) || (name === "tr" && top.name === "tr")) stack.pop();
      const el: El = { t: "el", name, attrs: attrs ?? "", kids: [] };
      stack.at(-1)!.kids.push(el);
      if (!VOID.has(name) && !selfClose) {
        if (RAW.has(name)) {
          const end = new RegExp(`</${name}\\s*>`, "i").exec(html.slice(at));
          const inner = end ? html.slice(at, at + end.index) : html.slice(at);
          if (inner) el.kids.push({ t: "text", s: inner });
          at = end ? at + end.index + end[0].length : html.length;
          TOKEN.lastIndex = at;
        } else stack.push(el);
      } else if (selfClose) el.attrs += " /";
    } else text(all); // a comment or CDATA, kept verbatim
  }
  text(html.slice(at));
  return root;
}

function serialize(n: Node): string {
  if (n.t === "text") return n.s;
  const inner = n.kids.map(serialize).join("");
  if (n.name === "#root") return inner;
  if (VOID.has(n.name) || n.attrs.endsWith(" /")) return `<${n.name}${n.attrs.replace(/ \/$/, "")}>`;
  return `<${n.name}${n.attrs}>${inner}</${n.name}>`;
}

const el = (name: string, kids: Node[], cls?: string): El => ({ t: "el", name, attrs: cls ? ` class="${cls}"` : "", kids });
const txt = (s: string): Text => ({ t: "text", s });
const isEl = (n: Node | undefined, name?: string): n is El => n?.t === "el" && (!name || n.name === name);
const blank = (n: Node) => n.t === "text" && !/\S/.test(n.s);
const solid = (kids: Node[]) => kids.filter((k) => !blank(k));

function classes(e: El): string[] {
  const m = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(e.attrs);
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").split(/\s+/).filter(Boolean);
}

function addClass(e: El, ...add: string[]): void {
  const have = classes(e);
  const all = [...have, ...add.filter((c) => !have.includes(c))].join(" ");
  if (/\sclass\s*=/i.test(e.attrs)) e.attrs = e.attrs.replace(/\sclass\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/i, ` class="${all}"`);
  else e.attrs += ` class="${all}"`;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
/** A node's text with tags gone and the common entities read, for matching (never for output). */
function textOf(n: Node): string {
  const raw = n.t === "text" ? n.s : n.kids.map(textOf).join("");
  return raw.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => (e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENTITIES[e.toLowerCase()] ?? m)));
}

function hasBlock(n: Node): boolean {
  return n.t === "el" && (BLOCKS.has(n.name) || n.kids.some(hasBlock));
}

function walk(n: Node, f: (e: El) => void): void {
  if (n.t !== "el") return;
  for (const k of [...n.kids]) walk(k, f);
  f(n);
}

// ── Stat groups ───────────────────────────────────────────────────────────────

const FIGURE_HOSTS = new Set(["div", "section", "aside", "header", "ul", "ol", "p", "footer"]);

/** An item of a stat group: 2 or 3 short leaf boxes and no loose words, the first a label. */
function figureParts(k: Node): El[] | undefined {
  if (!isEl(k) || k.name === "dl" || k.name === "table") return undefined;
  if (k.kids.some((c) => c.t === "text" && /\S/.test(c.s))) return undefined;
  const parts = solid(k.kids);
  if (parts.length < 2 || parts.length > 3 || !parts.every((p): p is El => isEl(p) && !hasBlock({ ...p, name: "span" }) && p.name !== "br" && p.name !== "img")) return undefined;
  const texts = parts.map((p) => textOf(p).trim());
  if (texts.some((t) => !t || t.length > 80) || texts[0]!.length > 40) return undefined;
  return parts;
}

function figures(e: El): void {
  if (!FIGURE_HOSTS.has(e.name)) return;
  const items = solid(e.kids);
  if (items.length < 2) return;
  const parts = items.map(figureParts);
  if (parts.some((p) => !p)) return;
  e.name = "dl";
  addClass(e, "figures");
  e.kids = (parts as El[][]).map(([label, value, note]) =>
    el("div", [el("dt", label!.kids), el("dd", [...value!.kids, ...(note ? [txt(" "), el("small", note.kids)] : [])])]),
  );
}

// ── Section numbers ───────────────────────────────────────────────────────────

// A section number in the heading's own text: "01Needs you", "01 Needs you", "1. Needs you",
// "2) Alerts". Not "3 replies owed" or "12 things": a count is the title's words.
const LEAD_NUMBER = /^\s*(?:(0\d|\d{1,2}(?=[.):]))[.):]?|(\d{2})(?=[A-Za-z]))\s*(?=\S)/;

function numberHeading(h: El): void {
  if (!/^h[1-4]$/.test(h.name)) return;
  const i = h.kids.findIndex((k) => !blank(k));
  const first = h.kids[i];
  if (!first) return;
  // A number in a box of its own, which the model's CSS kept apart from the title.
  if (isEl(first) && h.kids.slice(i + 1).some((k) => !blank(k)) &&!first.kids.some((k) => k.t === "el") && /^\s*\d{1,2}[.):]?\s*$/.test(textOf(first))) {
    const n = textOf(first).trim().replace(/[.):]$/, "");
    const rest = h.kids.slice(i + 1);
    if (rest[0]?.t === "text") rest[0] = txt(rest[0].s.replace(/^\s+/, ""));
    h.kids = [el("span", [txt(n)], "n"), txt(" "), ...rest];
    return;
  }
  if (first.t === "text") {
    const m = LEAD_NUMBER.exec(first.s);
    if (m) h.kids.splice(i, 1, el("span", [txt(m[1] ?? m[2]!)], "n"), txt(" " + first.s.slice(m[0].length)));
  }
}

// ── Sections ──────────────────────────────────────────────────────────────────

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);

function headingSlug(h: El): string {
  const kids = h.kids.filter((k) => !(isEl(k, "span") && classes(k).includes("n")));
  return slug(kids.map(textOf).join(""));
}

/** Each h2 and what follows it, up to the next h2, into a section, unless it's in one already. */
function sectionize(e: El): void {
  if (e.name === "section" || !e.kids.some((k) => isEl(k, "h2"))) return;
  const out: Node[] = [];
  let cur: El | undefined;
  for (const k of e.kids) {
    if (isEl(k, "h2")) out.push((cur = el("section", [k])));
    else if (cur && !isEl(k, "hr")) cur.kids.push(k);
    else ((cur = undefined), out.push(k));
  }
  e.kids = out;
}

function tagSection(s: El): void {
  if (s.name !== "section") return;
  const h = s.kids.find((k): k is El => isEl(k) && /^h[2-3]$/.test(k.name));
  const name = h && headingSlug(h);
  if (name && !classes(s).some((c) => c.startsWith("s-"))) addClass(s, `s-${name}`);
  if (name && /needs-you|to-do|todo|action/.test(name)) {
    const list = s.kids.find((k): k is El => isEl(k, "ul") || isEl(k, "ol"));
    if (list) todo(list);
  }
}

// ── Lists ─────────────────────────────────────────────────────────────────────

const DUE = /^(?:due\b|by\b|today|tonight|tomorrow|overdue|this week|next week|asap|(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\b|\d{1,2}[:/]\d\d|\d{4}-\d\d-\d\d|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d)/i;

/** A checklist: a short trailing tag in each item that reads like a deadline gets class due. */
function todo(list: El): void {
  addClass(list, "todo");
  for (const li of list.kids) {
    if (!isEl(li, "li")) continue;
    const parts = solid(li.kids);
    const last = parts.at(-1);
    if (parts.length > 1 && isEl(last) && ["span", "small", "time", "em", "code", "b", "strong"].includes(last.name) && textOf(last).trim().length <= 28 && DUE.test(textOf(last).trim())) addClass(last, "due");
  }
}

const TIME = /^\s*(\d{1,2}:\d\d(?:\s?[ap]m?)?|\d{1,2}\s?[ap]m?)(?![\w:])/i;

/** A list whose items mostly start with a time: a timeline, each time in <time>. */
function timeline(list: El): void {
  if (list.name !== "ul" && list.name !== "ol") return;
  const items = list.kids.filter((k): k is El => isEl(k, "li"));
  const starts = items.map((li) => {
    const first = li.kids.find((k) => !blank(k));
    if (first?.t === "text") return TIME.test(first.s) ? first : undefined;
    return isEl(first) && first.name !== "a" && !first.kids.some((k) => k.t === "el") && TIME.test(textOf(first)) && textOf(first).trim().length <= 12 ? first : undefined;
  });
  const timed = starts.filter(Boolean).length;
  if (timed < 2 || timed * 2 < items.length) return;
  addClass(list, "timeline");
  items.forEach((li, i) => {
    const first = starts[i];
    if (!first) return;
    if (first.t === "text") {
      const m = TIME.exec(first.s)!;
      li.kids.splice(li.kids.indexOf(first), 1, el("time", [txt(m[1]!)]), txt(" " + first.s.slice(m[0].length).replace(/^\s*[-–—·:]?\s*/, "")));
    } else if (first.name !== "time") addClass(first, "t");
  });
}

// ── Status words ──────────────────────────────────────────────────────────────

const STATUS: [RegExp, string][] = [
  [/^(?:ok|up|healthy|green|online|fine|passing|on track|all clear|clear|running|synced)$/i, "ok"],
  [/^(?:warn|warning|degraded|slow|late|stale|stuck|pending|watch|amber|yellow|due soon|behind)$/i, "warn"],
  [/^(?:down|failed|fail|failing|error|errors|offline|critical|overdue|red|broken|alert)$/i, "bad"],
];

function status(e: El): void {
  if (!["span", "small", "b", "strong", "em", "code", "td", "mark", "data"].includes(e.name) || e.kids.some((k) => k.t === "el")) return;
  const t = textOf(e).trim();
  const hit = STATUS.find(([re]) => re.test(t));
  if (hit) addClass(e, "st", hit[1]);
}

// ── Lede ──────────────────────────────────────────────────────────────────────

function lede(root: El): void {
  let host = root;
  // Through one wrapper (a model's <main> or <div class="brief">) to the content.
  const only = solid(root.kids);
  if (only.length === 1 && isEl(only[0]) && ["div", "main", "article"].includes(only[0].name)) host = only[0];
  for (const k of host.kids) {
    if (blank(k) || isEl(k, "h1") || isEl(k, "hr")) continue;
    if (isEl(k, "p") && textOf(k).trim().length >= 20) addClass(k, "lede");
    return;
  }
}

// ── Spacing ───────────────────────────────────────────────────────────────────

const box = (n: Node) => isEl(n) && (BOXES.has(n.name) || classes(n).length > 0);
const lastChar = (n: Node) => textOf(n).slice(-1);
const firstChar = (n: Node) => textOf(n).slice(0, 1);
// Punctuation that belongs to the word beside it: no space before a closer, none after an opener.
const NO_SPACE_BEFORE = /^[\s.,;:!?)\]}%'"’”…]?$/;
const NO_SPACE_AFTER = /^[\s(\[{$#@/'"‘“-]?$/;

/** A space between siblings that would otherwise touch, where one of them is a box. */
function space(e: El): void {
  if (RAW.has(e.name) || ["pre", "table", "thead", "tbody", "tfoot", "tr", "ul", "ol", "dl", "select"].includes(e.name)) return;
  const out: Node[] = [];
  for (const k of e.kids) {
    const prev = out.at(-1);
    if (prev && (box(prev) || box(k)) && !isEl(prev, "br") && !isEl(k, "br") && !NO_SPACE_AFTER.test(lastChar(prev)) && !NO_SPACE_BEFORE.test(firstChar(k))) out.push(txt(" "));
    out.push(k);
  }
  e.kids = out;
}

/**
 * The brief fragment from briefBody(), restructured to read right without CSS and to carry the
 * theme hooks listed at the top of this file. Idempotent: a brief already written this way (the
 * markup brief_publish asks for) comes out the same.
 */
export function repairBrief(html: string): string {
  const root = parse(html);
  walk(root, figures);
  walk(root, numberHeading);
  walk(root, sectionize);
  walk(root, tagSection);
  walk(root, timeline);
  walk(root, status);
  lede(root);
  walk(root, space);
  return serialize(root);
}

/**
 * What a page reads like with no CSS at all: tags gone, a line break for each block, one space
 * for each run of spaces. For tests, and for anything that needs the brief as plain text.
 */
export function readAsText(html: string): string {
  return textOf(parse(html.replace(/<\/?(?:div|p|ul|ol|li|dl|dt|dd|table|tr|section|article|header|footer|aside|h[1-6]|blockquote|pre|figure|hr|br)\b[^>]*>/gi, "\n")))
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n[\s]*/g, "\n")
    .trim();
}
