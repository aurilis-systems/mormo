// Mormo writes one canonical reply in light markdown. The app renders it; Signal and iMessage,
// which render nothing, get it flattened to the plain text Mormo has always sent there.
//
// The app never receives HTML. `parse` turns a reply into a small tree of known node types
// (paragraphs, lists, code, quotes, tables, links, cards), and the panel builds it with
// createElement and textContent (RENDER_SCRIPT), so text that looks like HTML stays text. A link
// keeps its href only when it is http(s) or mailto, checked here and again in the browser, and
// images become links: nothing is fetched from anywhere because a reply said so. Headings are
// shown as bold lines, since chat has no headers (docs/style-guide.md).
//
// The subset is deliberately smaller than CommonMark and leans towards how chat text is written:
// a single newline is a line break, and a line that isn't indented or a list marker ends a list.
// `plain` keeps every line that has no markdown in it exactly as it was, so a reply written the
// old way reaches Signal unchanged (test/markdown.test.ts holds snapshots of today's shapes).

import { isHash, shortHash } from "./cards.js";

export type Inline =
  | { t: "text"; v: string }
  | { t: "b" | "i"; c: Inline[] }
  | { t: "code"; v: string }
  /** Inline code that is a hash (commit, diff_hash, tx, address): shown short, copied whole. */
  | { t: "hash"; v: string; short: string }
  | { t: "a"; href: string; c: Inline[] }
  | { t: "br" };

export type Block =
  | { t: "p"; c: Inline[] }
  | { t: "ul"; items: Block[][] }
  | { t: "ol"; start: number; items: Block[][] }
  /** A code block; `lang` only ever comes from CODE_LANGS and only becomes a class. */
  | { t: "pre"; v: string; lang?: string }
  | { t: "quote"; c: Block[] }
  | { t: "table"; head: Inline[][]; rows: Inline[][][] }
  /** A link to one of Mormo's own pages, alone on its line: shown as a card that opens it. */
  | { t: "card"; href: string; title: string; line: string };

/** The schemes a link may have. Anything else (javascript:, data:, vbscript:, file:) stays text. */
export function safeHref(raw: string): string | undefined {
  const s = raw.trim();
  // Control characters and whitespace inside a URL are how scheme filters get dodged ("java\tscript:").
  if (!s || /[\u0000- \u007f-\u009f]/.test(s)) return undefined;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return undefined;
  }
  return ["https:", "http:", "mailto:"].includes(u.protocol) ? u.href : undefined;
}

/** A short label for a bare link: host and path, no query (a signed link's key stays out of sight). */
export function shortLabel(href: string, max = 40): string {
  try {
    const u = new URL(href);
    if (u.protocol === "mailto:") return u.pathname;
    const path = decodeURIComponent(u.pathname).replace(/\/$/, "");
    const s = u.hostname.replace(/^www\./, "") + path;
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  } catch {
    return href.length > max ? `${href.slice(0, max - 1)}…` : href;
  }
}

/** What each of Mormo's own page paths is, for its card. */
const OWN: [RegExp, (m: RegExpExecArray) => { kind: string; title: string; line?: string }][] = [
  [/^\/reports\/(\d+)$/, (m) => ({ kind: "Report", title: `Report ${m[1]}` })],
  [/^\/briefs\/(\d+)$/, (m) => ({ kind: "Brief", title: `Brief ${m[1]}` })],
  [/^\/changes\/(\d+)\/diff$/, (m) => ({ kind: `Self-edit #${m[1]}`, title: "Raw diff" })],
  [/^\/changes\/(\d+)$/, (m) => ({ kind: `Self-edit #${m[1]}`, title: "Full review", line: "summary, checks, every file and the diff" })],
  [/^\/changes\/?$/, () => ({ kind: "Self-edits", title: "All self-edits" })],
  [/^\/alerts\/(\d+)$/, (m) => ({ kind: "Alert", title: `Alert #${m[1]}` })],
  [/^\/approvals\/(\d+)$/, (m) => ({ kind: "Approval", title: `Approval batch ${m[1]}` })],
  [/^\/tasks\/(\d+)(?:\/runs\/\d+)?$/, (m) => ({ kind: "Task", title: `Task #${m[1]}` })],
  [/^\/v\/(.+)$/, (m) => ({ kind: "Vault doc", title: m[1]! })],
  [/^\/p\/[\w-]+$/, () => ({ kind: "Page", title: "Page" })],
  [/^\/f\/[\w-]+\/(.+)$/, (m) => ({ kind: "File", title: m[1]! })],
];

/** A card for a link to Mormo's own pages on `base` (cfg.pages.base_url), or undefined for any other link. */
export function ownCard(href: string, label: string, base?: string): Block | undefined {
  if (!base) return undefined;
  let u: URL, b: URL;
  try {
    u = new URL(href);
    b = new URL(base);
  } catch {
    return undefined;
  }
  if (u.origin !== b.origin) return undefined;
  let path: string;
  try {
    path = decodeURIComponent(u.pathname);
  } catch {
    return undefined;
  }
  for (const [re, f] of OWN) {
    const m = re.exec(path);
    if (!m) continue;
    const { kind, title, line } = f(m);
    // A bare link's label is only its shortened URL: the path says more.
    const l = label.trim();
    const named = l && l !== href && l !== shortLabel(href) ? l : title;
    return { t: "card", href, title: named, line: named === title ? `${kind} · ${line ?? u.hostname}` : `${kind} · ${title}` };
  }
  return undefined;
}

// ── Inline ────────────────────────────────────────────────────────────────────

// Spans whose insides are not emphasis: code, links, autolinks, bare URLs, escapes. They are
// cut out first and put back as nodes, so an underscore in a URL never starts italics.
const PROTECT =
  /(`+)([^`\n]|[^`\n][^\n]*?[^`\n])\1(?!`)|(!?)\[([^\]\n]*)\]\(\s*<?([^\s<>()]*(?:\([^\s<>()]*\)[^\s<>()]*)*)>?(?:\s+"[^"\n]*")?\s*\)|<((?:https?:\/\/|mailto:)[^\s<>]+)>|(https?:\/\/[^\s<>"']*[^\s<>"'.,;:!?)\]*_])|\\([!-\/:-@[-`{-~])/g;

const OPEN = "\u0000";
const CLOSE = "\u0001";

/** The inline nodes of one paragraph's text; newlines become line breaks. `bare` is how a bare URL is kept. */
function inlines(s: string, bare: "link" | "text" = "link"): Inline[] {
  const prot: Inline[] = [];
  const keep = (n: Inline) => `${OPEN}${prot.push(n) - 1}${CLOSE}`;
  const marked = s.replace(/[\u0000\u0001]/g, "").replace(PROTECT, (all, tick, code, _bang, label, url, auto, plainUrl, esc) => {
    if (tick) return keep(isHash(code) ? { t: "hash", v: code, short: shortHash(code) } : { t: "code", v: code });
    if (url !== undefined && label !== undefined) {
      const href = safeHref(url);
      const text = label.trim() || url;
      // No images: an image becomes a link to it, so nothing loads unless the owner taps.
      const c = inlines(text, "text").flatMap(unlink);
      return href ? keep({ t: "a", href, c: c.length ? c : [{ t: "text", v: shortLabel(href) }] }) : keep({ t: "text", v: text });
    }
    if (auto) {
      const href = safeHref(auto);
      return keep(href && bare === "link" ? { t: "a", href, c: [{ t: "text", v: shortLabel(href) }] } : { t: "text", v: auto });
    }
    if (plainUrl) {
      const href = safeHref(plainUrl);
      return keep(href && bare === "link" ? { t: "a", href, c: [{ t: "text", v: shortLabel(href) }] } : { t: "text", v: plainUrl });
    }
    if (esc) return keep({ t: "text", v: esc });
    return all;
  });
  return emphasis(marked, prot);
}

/** A link's label can't hold another link. */
function unlink(n: Inline): Inline[] {
  return n.t === "a" ? n.c : [n];
}

const word = (ch: string | undefined) => !!ch && /[\p{L}\p{N}]/u.test(ch);

/** Where a run of `d` opened at `i` closes on the same line, or -1. */
function closer(s: string, i: number, d: string): number {
  const ch = d[0]!;
  if (/\s/.test(s[i + d.length] ?? " ")) return -1;
  // Never inside a word: snake_case tool names stay whole, and "2*3*4" stays arithmetic.
  if (word(s[i - 1])) return -1;
  for (let j = s.indexOf(d, i + d.length + 1); j >= 0; j = s.indexOf(d, j + 1)) {
    const between = s.slice(i + d.length, j);
    if (between.includes("\n")) return -1;
    if (/\s/.test(s[j - 1]!)) continue;
    if (d.length === 1 && (s[j + 1] === ch || s[j - 1] === ch)) continue;
    if (word(s[j + d.length])) continue;
    if (!between) continue;
    return j;
  }
  return -1;
}

function emphasis(s: string, prot: Inline[]): Inline[] {
  const out: Inline[] = [];
  let text = "";
  const flush = () => {
    for (const [k, part] of text.split(/\u0000(\d+)\u0001/).entries()) {
      if (k % 2) out.push(prot[Number(part)]!);
      else
        part.split("\n").forEach((line, n) => {
          if (n) out.push({ t: "br" });
          if (line) out.push({ t: "text", v: line });
        });
    }
    text = "";
  };
  for (let i = 0; i < s.length; ) {
    const two = s.slice(i, i + 2);
    const d = two === "**" || two === "__" ? two : s[i] === "*" || s[i] === "_" ? s[i]! : "";
    const j = d ? closer(s, i, d) : -1;
    if (j < 0) {
      text += s[i];
      i++;
      continue;
    }
    flush();
    out.push({ t: d.length === 2 ? "b" : "i", c: emphasis(s.slice(i + d.length, j), prot) });
    i = j + d.length;
  }
  flush();
  return merge(out);
}

/** Adjacent text nodes as one. */
function merge(ns: Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const n of ns) {
    const last = out[out.length - 1];
    if (n.t === "text" && last?.t === "text") last.v += n.v;
    else out.push(n);
  }
  return out;
}

// ── Blocks ────────────────────────────────────────────────────────────────────

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const QUOTE = /^ {0,3}> ?/;
// No "+" bullets: "+ 2% today" at the start of a line must not reach Signal as "- 2% today".
const ITEM = /^( {0,3})([-*]|\d{1,9}[.)])[ \t]+(.*)$/;
const HEADING = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const TABLE_RULE = /^ *\|? *:?-{2,}:? *(?:\| *:?-{2,}:? *)*\|? *$/;

const blank = (l: string) => !l.trim();
const indentOf = (l: string) => /^ */.exec(l.replace(/\t/g, "    "))![0].length;
const isTable = (lines: string[], i: number) => lines[i]!.includes("|") && i + 1 < lines.length && lines[i + 1]!.includes("|") && TABLE_RULE.test(lines[i + 1]!);
const starts = (lines: string[], i: number) => FENCE.test(lines[i]!) || QUOTE.test(lines[i]!) || ITEM.test(lines[i]!) || HEADING.test(lines[i]!) || isTable(lines, i);

/** A table row's cells; "\|" is a pipe inside a cell. */
function cells(line: string): string[] {
  const parts = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/);
  return parts.map((c) => c.trim().replace(/\\\|/g, "|"));
}

interface Ctx {
  base?: string;
}

function blocks(lines: string[], ctx: Ctx): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (blank(line)) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      for (i++; i < lines.length && !lines[i]!.trimStart().startsWith(fence[1]!); i++) body.push(lines[i]!);
      i++;
      out.push({ t: "pre", v: body.join("\n") });
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i]!); i++) body.push(lines[i]!.replace(QUOTE, ""));
      out.push({ t: "quote", c: blocks(body, ctx) });
      continue;
    }
    if (ITEM.test(line)) {
      i = list(lines, i, ctx, out);
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      out.push({ t: "p", c: [{ t: "b", c: inlines(h[1]!) }] });
      i++;
      continue;
    }
    if (isTable(lines, i)) {
      const head = cells(line).map((c) => inlines(c));
      const rows: Inline[][][] = [];
      for (i += 2; i < lines.length && lines[i]!.includes("|") && !blank(lines[i]!); i++) {
        const r = cells(lines[i]!);
        rows.push(head.map((_, k) => inlines(r[k] ?? "")));
      }
      out.push({ t: "table", head, rows });
      continue;
    }
    const para: string[] = [line];
    for (i++; i < lines.length && !blank(lines[i]!) && !starts(lines, i); i++) para.push(lines[i]!);
    paragraph(para, ctx, out);
  }
  return out;
}

/** A paragraph, with each line that is only a link to Mormo's own pages pulled out as a card. */
function paragraph(lines: string[], ctx: Ctx, out: Block[]): void {
  let run: string[] = [];
  const push = () => {
    if (run.length) out.push({ t: "p", c: inlines(run.map((l) => l.trim()).join("\n")) });
    run = [];
  };
  for (const l of lines) {
    const c = inlines(l.trim());
    const card = c.length === 1 && c[0]!.t === "a" ? ownCard(c[0]!.href, plainInline(c[0]!.c), ctx.base) : undefined;
    if (card) {
      push();
      out.push(card);
    } else run.push(l);
  }
  push();
}

/** A list starting at line `i`: items of the same kind, each item's lines parsed as blocks. */
function list(lines: string[], i: number, ctx: Ctx, out: Block[]): number {
  const first = ITEM.exec(lines[i]!)!;
  const ordered = /\d/.test(first[2]!);
  const items: string[][] = [];
  let content = 0;
  while (i < lines.length) {
    const l = lines[i]!;
    const m = ITEM.exec(l);
    if (m && /\d/.test(m[2]!) === ordered && (!items.length || indentOf(l) < content)) {
      items.push([m[3]!]);
      content = m[1]!.length + m[2]!.length + 1;
      i++;
      continue;
    }
    if (blank(l)) {
      // A blank line keeps the list going only when what follows still belongs to it.
      let k = i + 1;
      while (k < lines.length && blank(lines[k]!)) k++;
      const next = lines[k];
      const nm = next !== undefined ? ITEM.exec(next) : null;
      if (next !== undefined && (indentOf(next) >= content || (nm && /\d/.test(nm[2]!) === ordered && indentOf(next) < content))) {
        items[items.length - 1]!.push("");
        i++;
        continue;
      }
      break;
    }
    if (indentOf(l) >= 2) {
      items[items.length - 1]!.push(l.replace(new RegExp(`^ {0,${content}}`), ""));
      i++;
      continue;
    }
    break;
  }
  const parsed = items.map((it) => blocks(it, ctx));
  out.push(ordered ? { t: "ol", start: Number(/\d+/.exec(first[2]!)![0]), items: parsed } : { t: "ul", items: parsed });
  return i;
}

/** A reply as the app shows it. `base` is Mormo's own pages origin, whose links become cards. */
export function parse(md: string, base?: string): Block[] {
  return blocks(md.replace(/\r\n?/g, "\n").split("\n"), { base });
}

// ── The owner's messages ──────────────────────────────────────────────────────

/** The fence tags kept, as a class on the block ("lang-sh"); any other tag is dropped. */
export const CODE_LANGS = ["sh", "bash", "shell", "console", "js", "javascript", "ts", "typescript", "json", "py", "python", "toml", "yaml", "yml", "sql", "diff", "html", "css", "go", "rust", "text"];

const OWN_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*)$/;
// Inline code, and https links as the panel has always linked them in the owner's text (`body`).
const OWN_INLINE = /(`+)([^`\n]|[^`\n][^\n]*?[^`\n])\1(?!`)|(https:\/\/[^\s<>"']*[^\s<>"'.,;:!?)])/g;

function ownInlines(s: string): Inline[] {
  const out: Inline[] = [];
  const text = (v: string) =>
    v.split("\n").forEach((line, n) => {
      if (n) out.push({ t: "br" });
      if (line) out.push({ t: "text", v: line });
    });
  let last = 0;
  for (const m of s.matchAll(OWN_INLINE)) {
    text(s.slice(last, m.index));
    last = m.index + m[0].length;
    const href = m[3] ? safeHref(m[3]) : undefined;
    out.push(m[1] ? { t: "code", v: m[2]! } : href ? { t: "a", href, c: [{ t: "text", v: m[3]! }] } : { t: "text", v: m[0] });
  }
  text(s.slice(last));
  return merge(out);
}

/**
 * A message the owner typed or pasted, for the app. Only code is read from it: fenced blocks
 * (``` or ~~~, which a pasted script output needs to keep its alignment) and inline `code`.
 * Everything else stays as typed, line breaks and all; "*", "#", "-" and indented lines are text,
 * since the owner didn't write them as markdown. A fence left open runs to the end of the message.
 */
export function parseOwn(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let run: string[] = [];
  const push = () => {
    while (run.length && blank(run[0]!)) run.shift();
    while (run.length && blank(run[run.length - 1]!)) run.pop();
    if (run.length) out.push({ t: "p", c: ownInlines(run.join("\n")) });
    run = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const m = OWN_FENCE.exec(lines[i]!);
    // "```ls```" on one line is inline code, as in CommonMark: a backtick fence's tag has no backticks.
    if (!m || (m[1]![0] === "`" && m[2]!.includes("`"))) {
      run.push(lines[i]!);
      continue;
    }
    push();
    const close = new RegExp(`^ {0,3}${m[1]![0]}{${m[1]!.length},}[ \\t]*$`);
    const body: string[] = [];
    for (i++; i < lines.length && !close.test(lines[i]!); i++) body.push(lines[i]!);
    if (i >= lines.length && body.length) {
      // Left open, but often only because the closing fence was pasted onto the last line.
      const end = body.length - 1;
      const cut = body[end]!.replace(new RegExp(`${m[1]![0]}{${m[1]!.length},}[ \\t]*$`), "");
      if (cut !== body[end] && cut.trim()) body[end] = cut;
      else if (cut !== body[end]) body.pop();
    }
    const lang = m[2]!.trim().split(/\s+/)[0]!.toLowerCase();
    out.push({ t: "pre", v: body.join("\n"), ...(CODE_LANGS.includes(lang) ? { lang } : {}) });
  }
  push();
  return out;
}

// ── Plain text, for Signal and iMessage ───────────────────────────────────────

function plainInline(ns: Inline[]): string {
  return ns.map((n) => (n.t === "text" || n.t === "code" || n.t === "hash" ? n.v : n.t === "br" ? "\n" : n.t === "a" ? plainInline(n.c) : plainInline(n.c))).join("");
}

/**
 * One line of text without its markup. A labelled link becomes its label, and its URL goes on
 * a line of its own after it: long links next to other text stop being tappable in Signal.
 * Bare URLs are kept exactly as written.
 */
function plainLine(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let after = false;
  for (const n of inlines(s, "text")) {
    if (n.t !== "a") {
      let v = n.t === "br" ? "\n" : plainInline([n]);
      if (after) {
        // Punctuation right after a link belongs with its label, not on a line of its own.
        const p = /^[.,;:!?)]+/.exec(v)?.[0] ?? "";
        if (p && out.length >= 2) out[out.length - 2] += p;
        v = v.slice(p.length).trimStart();
        after = false;
      }
      cur += v;
      continue;
    }
    const label = plainInline(n.c);
    const url = rawUrl(s, n.href);
    cur += label === url || label === shortLabel(n.href) ? "" : label;
    if (cur.trim()) out.push(cur.trimEnd());
    out.push(url);
    cur = "";
    after = true;
  }
  if (cur || !out.length) out.push(cur);
  return out;
}

/** The URL as the reply wrote it, so a flattened link reads exactly as the model gave it. */
function rawUrl(s: string, href: string): string {
  for (const m of s.matchAll(/\]\(\s*<?([^\s<>]+?)>?(?:\s+"[^"\n]*")?\s*\)/g)) if (safeHref(m[1]!) === href) return m[1]!;
  return href;
}

/**
 * A markdown reply as plain text: no markup characters, bullets as "- ", numbered lists as they
 * are, each link on its own line, tables as rows of cells joined by " · ", code as its text.
 * Text with no markdown in it comes back unchanged.
 */
export function plain(md: string): string {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    if (fence) {
      for (i++; i < lines.length && !lines[i]!.trimStart().startsWith(fence[1]!); i++) out.push(lines[i]!);
      continue;
    }
    if (isTable(lines, i)) {
      out.push(cells(line).map((c) => plainLine(c).join(" ")).join(" · "));
      for (i += 2; i < lines.length && lines[i]!.includes("|") && !blank(lines[i]!); i++) out.push(...rowLines(lines[i]!));
      i--;
      continue;
    }
    let rest = line;
    let lead = "";
    const q = /^( {0,3}> ?)+/.exec(rest);
    if (q) rest = rest.slice(q[0].length);
    const h = HEADING.exec(rest);
    if (h) rest = h[1]!;
    const m = ITEM.exec(rest);
    if (m) {
      lead = m[1]! + (/\d/.test(m[2]!) ? m[2]! : "-") + " ";
      rest = m[3]!;
    } else {
      lead = /^[ \t]*/.exec(rest)![0];
      rest = rest.slice(lead.length);
    }
    const [head, ...more] = plainLine(rest);
    out.push(lead + head, ...more);
  }
  return out.join("\n");
}

/** How a reply and the notices after it are joined (agent.ts asMessage). */
export const PART = "\n\n— — —\n";
/**
 * Messages Mormo's code writes in fixed plain shapes: an approval request, an alert from before
 * alerts were cards. A card (src/cards.ts) is markdown and is flattened like a reply.
 */
const FIXED = /^(🔐 Needs your OK|\S+ (NOTIFY|URGENT|CRITICAL) #\d+)/;

/**
 * An outbound message as a plain-text channel (Signal, iMessage) sends it. Only what the model
 * wrote is flattened: the reply before the first notice. Approval requests, alerts and the
 * notices after a reply come from code and go out exactly as written, so an item the owner is
 * asked to approve is never reshaped on the way.
 */
export function forPlainChannel(text: string): string {
  const [reply, ...notices] = text.split(PART);
  if (FIXED.test(reply!)) return text;
  return [plain(reply!), ...notices].join(PART);
}

/** A table row as one line of cells, with any links in it on the lines after. */
function rowLines(line: string): string[] {
  const urls: string[] = [];
  const row = cells(line).map((c) => {
    const [first, ...rest] = plainLine(c);
    urls.push(...rest.filter((r) => /^\S+:\S/.test(r)));
    return [first, ...rest.filter((r) => !/^\S+:\S/.test(r))].join(" ");
  });
  return [row.join(" · "), ...urls];
}

// ── The app's renderer ────────────────────────────────────────────────────────

/**
 * The browser side: builds a parsed reply with createElement and textContent only. Every href is
 * checked again here, so a tree that somehow carried another scheme still makes no live link.
 * A hash shows short; a tap shows it whole and copies it, a second tap folds it again. A code
 * block's Copy button copies its text exactly as sent; it sits in a row of its own above the code,
 * so it never covers the end of a long line. The language class is checked against CODE_LANGS
 * again. Self-contained, so the tests can run it against a stand-in document.
 */
export const RENDER_SCRIPT = `
const MD_LANGS=${JSON.stringify(CODE_LANGS)};
function mdEl(t,c,x){const e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e;}
function mdCopy(v){const b=mdEl('button','cp','Copy');b.type='button';b.title='Copy code';
 b.onclick=()=>{if(navigator.clipboard)navigator.clipboard.writeText(v).then(()=>{b.textContent='Copied';setTimeout(()=>{b.textContent='Copy';},1500);},()=>{});};return b;}
function mdSafe(h){return typeof h==='string'&&/^(https?:|mailto:)/i.test(h)&&!/[\\u0000-\\u0020]/.test(h);}
function mdLink(a,h){a.href=h;a.target='_blank';a.rel='noopener noreferrer';return a;}
function mdInl(ns,p){for(const n of ns||[]){
 if(n.t==='text')p.append(String(n.v));else if(n.t==='br')p.append(mdEl('br'));
 else if(n.t==='b'||n.t==='i')p.append(mdInl(n.c,mdEl(n.t==='b'?'strong':'em')));
 else if(n.t==='code')p.append(mdEl('code',null,String(n.v)));
 else if(n.t==='hash')p.append(mdHash(String(n.v),String(n.short)));
 else if(n.t==='a'){if(!mdSafe(n.href)){mdInl(n.c,p);continue;}const a=mdLink(mdEl('a'),n.href);a.title=n.href;p.append(mdInl(n.c,a));}}return p;}
function mdHash(v,s){const c=mdEl('code','hash',s);c.title=v;c.tabIndex=0;c.setAttribute('role','button');c.setAttribute('aria-label','copy '+v);
 c.onclick=()=>{const open=c.textContent!==v;c.textContent=open?v:s;if(open&&navigator.clipboard)navigator.clipboard.writeText(v).then(()=>{c.dataset.copied='1';setTimeout(()=>{delete c.dataset.copied;},1500);},()=>{});};
 c.onkeydown=(e)=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();c.onclick();}};return c;}
function mdList(bs){const f=document.createDocumentFragment();for(const b of bs||[])f.append(mdBlk(b));return f;}
function mdBlk(b){switch(b.t){
 case 'p':return mdInl(b.c,mdEl('p'));
 case 'ul':case 'ol':{const l=mdEl(b.t);if(b.t==='ol'&&b.start>1)l.start=b.start;for(const it of b.items){const li=mdEl('li');li.append(mdList(it));l.append(li);}return l;}
 case 'pre':{const w=mdEl('div','cb'),p=mdEl('pre'),v=String(b.v);p.append(mdEl('code',MD_LANGS.includes(b.lang)?'lang-'+b.lang:null,v));w.append(mdCopy(v),p);return w;}
 case 'quote':{const q=mdEl('blockquote');q.append(mdList(b.c));return q;}
 case 'table':{const w=mdEl('div','tw'),t=mdEl('table'),th=mdEl('thead'),hr=mdEl('tr'),tb=mdEl('tbody');for(const c of b.head)hr.append(mdInl(c,mdEl('th')));th.append(hr);
  for(const r of b.rows){const tr=mdEl('tr');for(const c of r)tr.append(mdInl(c,mdEl('td')));tb.append(tr);}t.append(th,tb);w.append(t);return w;}
 case 'card':{if(!mdSafe(b.href))return mdEl('p',null,String(b.title));const a=mdLink(mdEl('a','card'),b.href);a.append(mdEl('span','ct',String(b.title)),mdEl('span','cl',String(b.line)));return a;}}
 return mdEl('span');}
function mdDoc(bs){const d=mdEl('div','md');d.append(mdList(bs));return d;}
`;

/**
 * How the rendered reply looks, on the shared stylesheet's tokens (--ink, --mute, --rule, --link,
 * --mono), so dark mode follows them. Tables scroll sideways on a phone instead of squeezing.
 */
export const MARKDOWN_CSS = `
.md{line-height:1.5;overflow-wrap:anywhere}.md>:first-child{margin-top:0}.md>:last-child{margin-bottom:0}
.md p{margin:0 0 8px}.md ul,.md ol{margin:0 0 8px;padding-left:22px}.md li{margin:2px 0}.md li>p{margin:0}.md li>ul,.md li>ol{margin:2px 0 0}
.md strong{font-weight:600}.md a{color:var(--link)}
.md code{font-family:var(--bm,var(--mono));font-size:.9em;padding:1px 4px;border:1px solid var(--rule);border-radius:4px}
.md .cb{display:flex;flex-direction:column;margin:0 0 8px}.md pre{margin:0;padding:10px 12px;border:1px solid var(--rule);border-radius:8px;overflow-x:auto}.md pre code{padding:0;border:0;font-size:13px;white-space:pre;overflow-wrap:normal;tab-size:8}
.md .cp{align-self:flex-end;margin:0 0 4px;min-height:32px;padding:0 10px;font:12px var(--bm,var(--mono));color:var(--mute);background:var(--bg);border:1px solid var(--rule);border-radius:6px;cursor:pointer}
.md blockquote{margin:0 0 8px;padding-left:10px;border-left:3px solid var(--rule);color:var(--mute)}
.md .tw{overflow-x:auto;margin:0 0 8px}.md table{border-collapse:collapse;font-size:14px}.md th,.md td{padding:4px 10px 4px 0;border-bottom:1px solid var(--rule);text-align:left;vertical-align:top}.md th{font-weight:600}
.md .card{display:flex;flex-direction:column;justify-content:center;min-height:44px;margin:0 0 8px;padding:8px 12px;border:1px solid var(--rule);border-radius:10px;color:var(--ink);text-decoration:none;max-width:420px}
.md code.hash{cursor:pointer;word-break:break-all}.md code.hash[data-copied]::after{content:" copied";font-family:var(--bf,inherit);color:var(--mute)}
.md .card .ct{font-weight:600}.md .card .cl{font-family:var(--bm,var(--mono));font-size:12px;color:var(--mute)}
`;
