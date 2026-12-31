import { escapeHtml as esc } from "./esc.js";
import { SANS, UI_CSS } from "./style.js";

// Render helpers for Mormo's private pages: plain documents, structured the way markdown renders
// (docs/design-system.md). Each returns an HTML string.
//
// Escaping: a parameter named title (in page()), label or text is plain text and escaped here.
// Anything named html, meta, detail, error, cells or body is HTML the caller built, with every
// untrusted piece already passed through esc(). That split lets a row's meta hold a time with
// its local-time tooltip, or a code span.

export { esc };
export { UI_CSS, TOKENS, STYLE_MARKER } from "./style.js";

/** A section: an <h2>, with an optional muted line under it (a count, an "all →" link). */
export function heading(label: string, extraHtml = ""): string {
  return `<h2>${esc(label)}</h2>${extraHtml ? `<p class="meta">${extraHtml}</p>` : ""}`;
}

export interface RowItem {
  /** What the item is: first, in normal text. HTML. */
  title: string;
  /** The facts after it, muted, after a dash: times, numbers, a state word. HTML; left out when empty. */
  meta?: string;
  /** A muted line below. HTML; left out when empty. */
  detail?: string;
  /** Only when there is one: a red line below. HTML. */
  error?: string;
  /** Makes the title a link. */
  href?: string;
}

/** One list item's content: the title (a link with href), " — meta", then detail and error lines. Everything wraps. */
export function row(r: RowItem): string {
  const title = r.href ? `<a href="${esc(r.href)}">${r.title}</a>` : r.title;
  return `${title}${r.meta ? ` <span class="meta">— ${r.meta}</span>` : ""}${r.detail ? `<br><span class="meta">${r.detail}</span>` : ""}${r.error ? `<br><span class="err">${r.error}</span>` : ""}`;
}

/** A plain bulleted list of rows, or the empty line when there are none. */
export function rows(items: RowItem[], emptyText = "none"): string {
  return items.length ? `<ul>${items.map((r) => `<li>${row(r)}</li>`).join("")}</ul>` : empty(emptyText);
}

/** "label: value" as a plain list. Pairs with an empty value are left out. */
export function kv(pairs: [label: string, html: string | undefined | null | false][]): string {
  const shown = pairs.filter((p): p is [string, string] => !!p[1]);
  return shown.length ? `<ul>${shown.map(([k, v]) => `<li>${esc(k)}: ${v}</li>`).join("")}</ul>` : "";
}

export interface TableOpts {
  /** Numeric columns: right-aligned, in mono so the digits line up. */
  right?: number[];
}

/**
 * A plain table with thin rules and the column headers once at the top. It sits in its own box,
 * so a table too wide for a phone scrolls there instead of widening the page. Cells are HTML.
 * With every header blank (label/value rows, whose columns need no names) there is no header row.
 */
export function table(head: string[], cells: string[][], o: TableOpts = {}, emptyText = "none"): string {
  if (!cells.length) return empty(emptyText);
  const r = (i: number) => (o.right?.includes(i) ? ' class="r"' : "");
  const thead = head.some(Boolean) ? `<thead><tr>${head.map((h, i) => `<th${r(i)}>${esc(h)}</th>`).join("")}</tr></thead>` : "";
  return `<div class="tw"><table>${thead}<tbody>${cells.map((row) => `<tr>${row.map((c, i) => `<td${r(i)}>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

/** The empty state: one muted line. */
export function empty(text: string): string {
  return `<p class="meta">${esc(text)}</p>`;
}

export interface LinkItem {
  label: string;
  /** Left out for the current item when it has nowhere else to go. */
  href?: string;
  /** The page or view being shown: plain bold, not a link. */
  current?: boolean;
  /** For a link whose label alone doesn't say what it does ("Remove"). */
  title?: string;
}

/** A line of text links, "a · b · c", the current one in plain bold. Labels are text. */
export function links(items: LinkItem[]): string {
  return items
    .map((l) => (l.current || !l.href ? `<b${l.current ? ' aria-current="page"' : ""}>${esc(l.label)}</b>` : `<a href="${esc(l.href)}"${l.title ? ` title="${esc(l.title)}"` : ""}>${esc(l.label)}</a>`))
    .join(" · ");
}

/** The footer: a rule, then the parts on one muted line. Parts are HTML. */
export function footer(parts: string[]): string {
  const p = parts.filter(Boolean);
  return p.length ? `<hr><footer class="meta">${p.join(" · ")}</footer>` : "";
}

export interface NavItem {
  key: string;
  label: string;
  path: string;
  /** How many things wait there; shown after the label when there are any. */
  count?: number;
}

export interface PageOpts {
  /** The <title> and the <h1>. Text. */
  title: string;
  /** Without a nav, the first line reads "mormo · <kicker>". Text; defaults to the title, lowercased. */
  kicker?: string;
  /** Where "mormo" on that line goes. Default "/", the app's home. */
  home?: string;
  /** At the end of the line under the title (a pause link). HTML. */
  topRight?: string;
  /** The app's nav; only for pages behind an app session (signed in). */
  nav?: { items: readonly NavItem[]; current: string; tabs?: readonly NavItem[]; tab?: string };
  /** A muted line under the title. HTML. */
  lede?: string;
  body: string;
  footer?: string;
  /** Meta-refresh every so many seconds (pages are script-free). */
  refresh?: number;
  /** A little page-specific CSS. Colors only as var(--…): the design-system test rejects hex. */
  css?: string;
  /** The <h1> when it differs from the <title>. Text. Empty: no <h1>, for a body that has its own (a brief's), so the title shows once. */
  h1?: string;
  /**
   * The first line, replacing "mormo · kicker". HTML. Empty leaves the line out: a public page's
   * reader isn't the owner, and "/" on its host isn't Mormo's home.
   */
  top?: string;
  /** Extra tags for the document head (the app's manifest link). HTML, never from untrusted text. */
  head?: string;
}

/** One bar of links: the sections, or the tabs inside one. The current one is bold, and still a link when it leads back up. */
function bar(label: string, items: readonly NavItem[], current: string | undefined): string {
  const count = (i: NavItem) => (i.count === undefined ? "" : ` <span data-count="${esc(i.key)}" title="waiting on you"${i.count ? "" : " hidden"}>${i.count || ""}</span>`);
  return `<nav aria-label="${label}">${items.map((i) => `<a href="${esc(i.path)}"${i.key === current ? ' aria-current="page"' : ""}>${esc(i.label)}${count(i)}</a>`).join("")}</nav>`;
}

/** The page shell: the document head, the stylesheet, a line of links on top, the title. */
export function page(o: PageOpts): string {
  const top = o.top !== undefined
    ? o.top
    : o.nav
    ? bar("sections", o.nav.items, o.nav.current) + (o.nav.tabs ? bar("tabs", o.nav.tabs, o.nav.tab) : "")
    : `<p class="meta"><a href="${esc(o.home ?? "/")}">mormo</a> · ${esc(o.kicker ?? o.title.toLowerCase())}</p>`;
  const lede = [o.lede, o.topRight].filter(Boolean).join(" · ");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow">${o.refresh ? `<meta http-equiv="refresh" content="${o.refresh}">` : ""}<title>${esc(o.title)}</title>${o.head ?? ""}<style>${UI_CSS}${o.css ?? ""}</style></head>
<body><div class="wrap">${top}
${o.h1 === "" ? "" : `<h1>${esc(o.h1 ?? o.title)}</h1>`}${lede ? `<p class="meta">${lede}</p>` : ""}
${o.body}${o.footer ?? ""}</div></body></html>`;
}

// The back link's own blue: it sits on a page that isn't ours, whose background we don't know,
// so it uses a blue that reads on both white and near-black pages rather than our tokens.
const BACK_LINK = { light: "#0969da", dark: "#4493f8" } as const;

/**
 * A small back link put first on a page that isn't ours (a model-written brief), on its own line
 * in normal flow, so it pushes the page down instead of covering its first line. It sits in the
 * same column as our pages (760px, 16px side padding), with no box. Inline styles can't follow
 * the dark-mode media query, so a tiny <style> carries the dark blue; !important there and the
 * complete inline styles keep the page's own CSS from easily restyling or hiding it.
 */
export function backLink(href: string, text: string, note?: string): string {
  const font = `13px/1.5 ${SANS.replaceAll('"', "'")}`;
  const reset = "position:static;float:none;background:none;border:0;box-shadow:none;";
  return (
    `<style>a.mormo-back{color:${BACK_LINK.light}!important}@media(prefers-color-scheme:dark){a.mormo-back{color:${BACK_LINK.dark}!important}}</style>` +
    `<div style="display:block;${reset}box-sizing:border-box;max-width:760px;margin:0 auto;padding:8px 16px;text-align:left;font:${font}">` +
    `<a class="mormo-back" href="${esc(href)}" style="${reset}padding:0;margin:0;color:${BACK_LINK.light};font:${font};text-decoration:underline">${esc(text)}</a>` +
    (note ? `<span style="${reset}padding:0;margin:0 0 0 12px;color:#6e7781;font:${font}">${esc(note)}</span>` : "") +
    `</div>`
  );
}

/** Relative time, "6s ago" or "in 10h", from the nearest unit. Empty for no time. */
export function ago(at: number | null | undefined, now: number): string {
  if (!at) return "";
  const d = Math.abs(at - now);
  const s = Math.round(d / 1000);
  const text = s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 * 2 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
  return at > now ? `in ${text}` : `${text} ago`;
}
