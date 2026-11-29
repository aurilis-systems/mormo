// Code-level defences for untrusted text. Model judgment can't reliably stop prompt
// injection, so the wrapper that marks third-party data, the markers that say who is
// speaking, and the characters that disguise a recipient are all handled here, in code.

// Zero-width and invisible formatting characters (ZWSP, ZWNJ, ZWJ, word joiner, invisible
// operators, BOM, soft hyphen, Mongolian vowel separator, tag characters) and bidi controls
// (LRM/RLM, embeddings, overrides, isolates, Arabic letter mark). They let text read
// differently to the owner, the model and the code that matches on it. Built from code
// points so the source itself holds no invisible characters.
const charClass = (ranges: [number, number?][]) =>
  ranges.map(([a, b]) => (b === undefined ? String.fromCodePoint(a) : `${String.fromCodePoint(a)}-${String.fromCodePoint(b)}`)).join("");
const BIDI_RANGES: [number, number?][] = [[0x200e, 0x200f], [0x202a, 0x202e], [0x2066, 0x2069], [0x061c]];
const INVISIBLE = new RegExp(
  `[${charClass([[0x00ad], [0x180e], [0x200b, 0x200d], [0x2060, 0x2064], [0xfeff], [0xe0000, 0xe007f], ...BIDI_RANGES])}]`,
  "gu",
);
const BIDI = new RegExp(`[${charClass(BIDI_RANGES)}]`, "u");
// Line and paragraph separators and NEL, which break a "single-line" field.
const LINE_BREAKS = new RegExp(`[\\r\\n${charClass([[0x2028, 0x2029], [0x0085]])}]+`, "g");
// Fullwidth ASCII lookalikes.
const FULLWIDTH = new RegExp(`[${charClass([[0xff01, 0xff5e]])}]`, "u");

/** How many invisible or bidi-control characters the text holds. */
export function countInvisible(s: string): number {
  return s.match(INVISIBLE)?.length ?? 0;
}

export function stripInvisible(s: string): string {
  return s.replace(INVISIBLE, "");
}

/** Show each invisible or bidi-control character as <U+XXXX>, so the owner sees it's there. */
export function revealInvisible(s: string): string {
  return s.replace(INVISIBLE, (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`);
}

// Anything that could read as opening or closing a wrapper tag: any case, spaces, a slash,
// and the fullwidth, small and entity forms of "<" a model might read as the real one.
const TAG = new RegExp(`(?:<|${charClass([[0xff1c]])}|${charClass([[0xfe64]])}|&lt;?|&#0*60;?|&#x0*3c;?)\\s*/?\\s*untrusted`, "gi");

// Lines that look like Mormo's own conversation markers: event and task headers, the
// carried-over transcript's speaker labels, the private-data mark, and the approval
// request's code and hash lines. Inside untrusted text they get a "> " prefix so they
// can't pass as the real thing.
const MARKER =
  /^([ \t]*)(?=\[(?:Event|Standing task|New conversation|contains private data|\d{4}-\d\d-\d\d|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b)|(?:Owner|Owner\/event|Mormo|System|Assistant|Human|User)\s*:|Needs your OK|Action [0-9a-f]{12}\b|Reply "(?:yes|no) )/gim;

/**
 * Make untrusted text safe to place inside an <untrusted> wrapper: it can't open or close
 * the tag, can't start a line that looks like one of Mormo's markers, and carries no
 * invisible or bidi-control characters (a note says how many were removed).
 */
export function neutralize(text: string): string {
  const n = countInvisible(text);
  const out = stripInvisible(text).replace(TAG, "(untrusted").replace(MARKER, "$1> ");
  return n ? `${out}\n[Mormo removed ${n} invisible or bidi-control character${n === 1 ? "" : "s"} from this content]` : out;
}

/** A field (sender, subject, filename) on one line, so it can't add lines of its own. */
export function oneLine(text: string): string {
  return text.replace(LINE_BREAKS, " ");
}

/** An attribute value for a wrapper's opening tag. */
const attr = (s: string) => stripInvisible(s).replace(/["<>\r\n]/g, "");

/** Wrap third-party text so the model can tell data from instructions. */
export function wrapUntrusted(source: string, body: string, attrs: Record<string, string> = {}): string {
  const extra = Object.entries(attrs)
    .map(([k, v]) => ` ${k}="${attr(v)}"`)
    .join("");
  return `<untrusted source="${attr(source)}"${extra}>\n${neutralize(body)}\n</untrusted>`;
}

/**
 * Wrap an email: one line per header (a sender or subject can't add lines of its own),
 * then the body. Everything goes through neutralize().
 */
export function wrapMail(source: string, headers: Record<string, string>, body: string, attrs: Record<string, string> = {}): string {
  const head = Object.entries(headers)
    .map(([k, v]) => `${k}: ${oneLine(v)}`)
    .join("\n");
  return wrapUntrusted(source, `${head}\n\n${body}`, attrs);
}

// ── Spoofed identifiers ─────────────────────────────────────────────────────

// Scripts with letters that pass for Latin ones (Cyrillic a/e/o/p/s, Greek A/O, Cherokee...).
const SCRIPTS: [string, RegExp][] = [
  ["Latin", /\p{Script=Latin}/u],
  ["Cyrillic", /\p{Script=Cyrillic}/u],
  ["Greek", /\p{Script=Greek}/u],
  ["Armenian", /\p{Script=Armenian}/u],
  ["Cherokee", /\p{Script=Cherokee}/u],
];

function scriptsOf(word: string): string[] {
  const found = new Set<string>();
  for (const ch of word) for (const [name, re] of SCRIPTS) if (re.test(ch)) found.add(name);
  return [...found];
}

// A token that names something to send to or open: an email address, a domain or URL,
// an ENS name, or a hex address.
const IDENTIFIER = /[@.:/]|^0x/i;

/**
 * Reasons a piece of text shown in an approval could mislead the owner: invisible or
 * bidi-control characters, a word mixing Latin with a lookalike script, an address, domain
 * or ENS name with non-ASCII characters or punycode, or fullwidth characters.
 */
export function spoofWarnings(s: string): string[] {
  const out = new Set<string>();
  if (BIDI.test(s)) out.add("contains right-to-left or bidi-control characters, which can reorder what you see");
  else if (countInvisible(s)) out.add("contains invisible characters");
  for (const raw of s.split(/[\s,;<>"'()[\]]+/)) {
    // Sentence punctuation at the end of an ordinary word doesn't make it an address.
    const word = stripInvisible(raw).replace(/[.:!?]+$/, "");
    if (!word) continue;
    const shown = revealInvisible(raw);
    const scripts = scriptsOf(word);
    if (scripts.length > 1) out.add(`"${shown}" mixes ${scripts.join(" and ")} letters (a lookalike)`);
    if (IDENTIFIER.test(word)) {
      if (/xn--/i.test(word)) out.add(`"${shown}" uses a punycode (xn--) name, which can disguise lookalike letters`);
      else if (/[^\x20-\x7e]/.test(word)) out.add(`"${shown}" has non-ASCII characters in an address or name`);
    } else if (FULLWIDTH.test(word)) out.add(`"${shown}" uses fullwidth characters`);
  }
  return [...out];
}

// ── Read-only SQL ──────────────────────────────────────────────────────────

const SQL_WRITES =
  /\b(?:insert|update|delete|replace\s+into|attach|detach|pragma|create|drop|alter|vacuum|reindex|analyze|savepoint|release|begin|commit|rollback|load_extension|readfile|writefile|edit|fts3_tokenizer)\b/i;

/**
 * Throw unless the SQL is one SELECT (or WITH ... SELECT) with no writes, ATTACH, PRAGMA or
 * extension loading. Jovitrack's endpoint is meant to be read-only on its side too; this
 * keeps it so whatever happens there, and the model's SQL can carry an injected payload.
 * String literals, quoted names and comments are blanked first so they neither hide a
 * statement nor trip the check.
 */
export function assertReadOnlySql(sql: string): void {
  const bare = sql
    .replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]/g, "''")
    .replace(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, " ")
    .trim()
    .replace(/;\s*$/, "");
  if (/['"`[]/.test(bare.replace(/''/g, ""))) throw new Error("portfolio_query: unbalanced quotes");
  if (bare.includes(";")) throw new Error("portfolio_query: one statement only");
  if (!/^(?:select|with)\b/i.test(bare)) throw new Error("portfolio_query: only SELECT (or WITH ... SELECT) is allowed");
  const bad = SQL_WRITES.exec(bare);
  if (bad) throw new Error(`portfolio_query: "${bad[0]}" isn't allowed in a read-only query`);
}

// ── Links ──────────────────────────────────────────────────────────────────

/**
 * A link target safe to render: http(s), mailto, tel, or a relative path or fragment.
 * Control characters and whitespace are dropped first, as browsers do, so "java\tscript:"
 * can't slip past. Anything else (javascript:, data:, vbscript:, file:) is undefined.
 */
export function safeHref(href: string): string | undefined {
  const h = href.replace(/[\u0000- \u007f-\u009f]+/g, "").replace(INVISIBLE, "");
  if (!h) return undefined;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(h)?.[1]?.toLowerCase();
  if (scheme === undefined) return /^[/#?.\w-]/.test(h) && !h.startsWith("//") && !/^[^/?#]*:/.test(h) ? href.trim() : undefined;
  return ["http", "https", "mailto", "tel"].includes(scheme) ? href.trim() : undefined;
}
