// The brief themes: how a brief page (/briefs/<id>, the archive, the portal's copies) looks. The
// owner loosened the plain-only rule for briefs alone (docs/archive/2026-12/brief-design-options.md has the
// research and the reasons for each option): Berkeley Mono, grids, greys, a little color and
// more spacing, where they help reading. Everything else stays on the plain stylesheet.
//
// A theme is CSS on top of UI_CSS, over the markup repairBrief() leaves (src/brief-markup.ts):
// .brief around the brief, dl.figures for stats, h2 > span.n for section numbers, section.s-<slug>,
// ul.todo with .due tags, .timeline with <time>, .st.ok/.warn/.bad on status words, p.lede. No
// theme hides or reorders content, and every one reads right with the CSS gone. Each sets its own
// colors as tokens, light and dark (prefers-color-scheme); test/brief-themes.test.ts checks every
// text color against its backgrounds for WCAG AA (4.5:1). No emoji, no images, nothing loaded but
// the font, from this server.

export const BRIEF_THEMES = ["plain", "mono", "editorial", "ledger", "timeline", "swiss"] as const;
export type BriefTheme = (typeof BRIEF_THEMES)[number];
export const DEFAULT_BRIEF_THEME: BriefTheme = "plain";

export const isBriefTheme = (s: unknown): s is BriefTheme => typeof s === "string" && (BRIEF_THEMES as readonly string[]).includes(s);

export interface ThemeInfo {
  name: string;
  /** One line for the gallery and the setting. */
  summary: string;
}

export const THEME_INFO: Record<BriefTheme, ThemeInfo> = {
  plain: { name: "Plain (current)", summary: "The shared plain document look, with the stats and section numbers fixed. The default." },
  mono: { name: "Mono dashboard", summary: "Berkeley Mono labels and numbers in a 3-up grid of grey tiles, sans body, color only for status." },
  editorial: { name: "Refined editorial", summary: "A lede sentence, strong type hierarchy, mono section numbers in a gutter, generous spacing." },
  ledger: { name: "Ledger", summary: "Mostly Berkeley Mono, aligned key/value rows, greyscale, small colored status dots." },
  timeline: { name: "Timeline and checklist", summary: "Events on a vertical time rail, Needs you as a checklist with due tags, compact alerts and fleet." },
  swiss: { name: "Swiss grid", summary: "A strict grid, large numerals for the key stats, one accent color." },
};

/** A theme's colors. Every text token must read at 4.5:1 on bg and on tile. */
export interface ThemeTokens {
  bg: string;
  tile: string;
  ink: string;
  mute: string;
  rule: string;
  link: string;
  ok: string;
  warn: string;
  bad: string;
  accent: string;
}

const GREY: { light: ThemeTokens; dark: ThemeTokens } = {
  light: { bg: "#ffffff", tile: "#f2f2f2", ink: "#111111", mute: "#595959", rule: "#d0d0d0", link: "#0645ad", ok: "#1a7f37", warn: "#8a5a00", bad: "#c00000", accent: "#111111" },
  dark: { bg: "#111111", tile: "#1e1e1e", ink: "#e6e6e6", mute: "#a6a6a6", rule: "#3a3a3a", link: "#8ab4f8", ok: "#4ac26b", warn: "#e3b341", bad: "#ff7b72", accent: "#e6e6e6" },
};

export const THEME_TOKENS: Record<Exclude<BriefTheme, "plain">, { light: ThemeTokens; dark: ThemeTokens }> = {
  mono: GREY,
  editorial: {
    light: { ...GREY.light, bg: "#fcfcfa", tile: "#f3f2ee", ink: "#1a1a1a", mute: "#5c5c58" },
    dark: { ...GREY.dark, bg: "#141413", tile: "#1f1f1d", ink: "#ecebe6", mute: "#a8a7a1" },
  },
  ledger: GREY,
  timeline: GREY,
  swiss: {
    light: { ...GREY.light, ink: "#000000", accent: "#c8102e", bad: "#c8102e" },
    dark: { ...GREY.dark, bg: "#0d0d0d", ink: "#f2f2f2", accent: "#ff6b6b", bad: "#ff6b6b" },
  },
};

const vars = (t: ThemeTokens) =>
  Object.entries(t)
    .map(([k, v]) => `--${k}:${v}`)
    .join(";");

const BM = `"Berkeley Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace`;

// Every theme, the plain one too: the repaired markup's stats spaced as a plain list, label over
// value. Layout only, no color or type, so the plain theme is exactly the shared look
// (test/style-guide.test.ts holds it to that).
const BASE = `
.brief dl.figures{margin:12px 0}.brief dl.figures>div{margin:0 0 8px;min-width:0}.brief dl.figures dd{margin:0}
`;

// The designed themes share these: their own tokens, the mono face, status colors, plain lists.
const designed = (t: { light: ThemeTokens; dark: ThemeTokens }) => `
:root{${vars(t.light)};--bm:${BM}}
@media(prefers-color-scheme:dark){:root{${vars(t.dark)}}}
body{background:var(--bg);color:var(--ink)}
.brief dd small{display:block}
.brief .st.ok{color:var(--ok)}.brief .st.warn{color:var(--warn)}.brief .st.bad{color:var(--bad)}
.brief ul.todo,.brief .timeline{list-style:none;padding-left:0}
code,td.r,time,.t{font-family:var(--bm)}
.brief .tw table{width:100%}
`;

const CSS: Record<Exclude<BriefTheme, "plain">, string> = {
  // a. Grey tiles in a 3-up grid; mono for every label and number; sans for reading.
  mono: `
.wrap{max-width:1040px}
h1{font-size:22px;margin:12px 0 4px}
.brief p.lede{font-size:18px;line-height:1.45;margin:8px 0 16px}
.brief dl.figures{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin:16px 0}
.brief dl.figures>div{background:var(--tile);padding:10px 10px 12px;margin:0}
.brief dl.figures dt{font:12px/1.3 var(--bm);color:var(--mute)}
.brief dl.figures dd{font:600 20px/1.2 var(--bm);font-variant-numeric:tabular-nums;margin-top:4px}
.brief dl.figures dd small{font:13px/1.35 var(--sans);color:var(--mute);margin-top:4px}
.brief section{background:var(--tile);padding:12px 14px;margin:8px 0}
.brief h2{font:600 13px/1.3 var(--bm);color:var(--mute);margin:0 0 8px}.brief h2 .n{color:var(--ink);margin-right:4px}
.brief section>:last-child{margin-bottom:0}
.brief th,.brief td{border-bottom-color:var(--rule)}
@media(min-width:760px){.brief{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 8px}.brief>*{grid-column:1/-1}.brief>section{grid-column:auto;margin:0 0 8px}}
`,
  // b. One column at reading width, a lede, big clear headings, numbers out in a mono gutter.
  editorial: `
body{font-size:17px;line-height:1.6}
.wrap{max-width:680px;padding-left:20px;padding-right:20px}
h1{font-size:30px;line-height:1.15;letter-spacing:-.01em;margin:24px 0 8px}
.brief p.lede{font-size:21px;line-height:1.45;margin:16px 0 28px}
.brief dl.figures{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px 20px;border-top:2px solid var(--ink);border-bottom:1px solid var(--rule);padding:16px 0;margin:24px 0 8px}
@media(min-width:640px){.brief dl.figures{grid-template-columns:repeat(4,minmax(0,1fr))}}
.brief dl.figures>div{margin:0}
.brief dl.figures dt{font-size:13px}
.brief dl.figures dd{font-size:22px;font-weight:650;line-height:1.2;font-variant-numeric:tabular-nums}
.brief dl.figures dd small{font-size:14px;font-weight:400;margin-top:2px}
.brief section{position:relative;padding-left:40px;margin:40px 0}
.brief h2{font-size:23px;line-height:1.25;margin:0 0 12px}
.brief h2 .n{position:absolute;left:0;top:.45em;font:500 13px/1 var(--bm);color:var(--mute)}
.brief li{margin:8px 0}
@media(min-width:640px){.brief section{padding-left:56px}}
`,
  // c. A ledger: mono throughout, key and value lined up on dotted rules, status as a dot and a word.
  ledger: `
body{font:15px/1.55 var(--bm)}
h1{font:600 19px/1.3 var(--bm);margin:16px 0 4px}
.brief h2{font:600 15px/1.4 var(--bm);border-bottom:1px solid var(--ink);padding-bottom:4px;margin:32px 0 4px}
.brief p.lede{margin:8px 0 16px}
.brief dl.figures{display:grid;grid-template-columns:minmax(0,45%) minmax(0,1fr);border-top:1px solid var(--ink);margin:16px 0}
.brief dl.figures>div{display:contents}
.brief dl.figures dt,.brief dl.figures dd{padding:6px 0;border-bottom:1px dotted var(--rule)}
.brief dl.figures dt{padding-right:12px}
.brief dl.figures dd{text-align:right;font-weight:600;font-variant-numeric:tabular-nums}
.brief dl.figures dd small{font-weight:400;font-size:13px}
.brief ul,.brief ol{list-style:none;padding-left:0}
.brief li{margin:0;padding:5px 0;border-bottom:1px dotted var(--rule)}
.brief th,.brief td{border-bottom:1px dotted var(--rule);font-variant-numeric:tabular-nums}
.brief td:last-child{text-align:right}
.brief .st.ok,.brief .st.warn,.brief .st.bad{color:var(--ink)}
.brief .st::before{content:"";display:inline-block;width:.55em;height:.55em;border-radius:50%;margin-right:.45em;vertical-align:.08em;background:var(--mute)}
.brief .st.ok::before{background:var(--ok)}.brief .st.warn::before{background:var(--warn)}.brief .st.bad::before{background:var(--bad)}
`,
  // d. The day on a rail, Needs you as boxes to tick with due tags, the long tail kept small.
  timeline: `
h1{font-size:24px;margin:12px 0 4px}
.brief h2{font-size:18px;margin:28px 0 8px}.brief h2 .n{font:500 13px/1 var(--bm);color:var(--mute);margin-right:6px}
.brief dl.figures{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 16px;margin:12px 0;padding:10px 0;border-top:1px solid var(--rule);border-bottom:1px solid var(--rule)}
@media(min-width:640px){.brief dl.figures{grid-template-columns:repeat(4,minmax(0,1fr))}}
.brief dl.figures>div{margin:0}.brief dl.figures dt{font:12px/1.3 var(--bm)}.brief dl.figures dd{font-weight:600}
.brief .timeline{border-left:2px solid var(--rule);margin:12px 0 12px 6px}
.brief .timeline li{position:relative;margin:0;padding:0 0 14px 20px}
.brief .timeline li::before{content:"";position:absolute;left:-7px;top:.4em;width:8px;height:8px;border:2px solid var(--ink);border-radius:50%;background:var(--bg)}
.brief .timeline time,.brief .timeline .t{display:block;font:600 13px/1.4 var(--bm);color:var(--mute)}
.brief ul.todo li{position:relative;margin:0;padding:10px 0 10px 32px;border-bottom:1px solid var(--rule)}
.brief ul.todo li::before{content:"";position:absolute;left:0;top:12px;width:16px;height:16px;border:2px solid var(--ink)}
.brief .due{display:inline-block;font:12px/1.4 var(--bm);border:1px solid var(--mute);padding:0 6px;margin-left:4px;white-space:nowrap}
.brief .due.st.bad,.brief .due.st.warn{border-color:currentColor}
.brief section[class*="s-alert"],.brief section[class*="s-fleet"],.brief section[class*="s-health"]{font-size:14px;line-height:1.45}
.brief section[class*="s-alert"] li,.brief section[class*="s-fleet"] li,.brief section[class*="s-health"] li{margin:2px 0}
.brief section[class*="s-alert"] td,.brief section[class*="s-fleet"] td{padding-top:2px;padding-bottom:2px}
`,
  // e. A strict four-column grid, big numerals for the stats, one accent and nothing else colored.
  swiss: `
.wrap{max-width:1100px}
h1{font-size:34px;line-height:1.05;letter-spacing:-.02em;border-top:8px solid var(--accent);padding-top:12px;margin:12px 0 8px}
.brief{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));column-gap:16px}
.brief>*{grid-column:1/-1}
.brief p.lede{font-size:19px;line-height:1.4;font-weight:500}
.brief dl.figures{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:24px 16px;margin:24px 0}
.brief dl.figures>div{margin:0;border-top:2px solid var(--ink);padding-top:6px}
.brief dl.figures dt{font-size:12px;font-weight:600;color:var(--ink)}
.brief dl.figures dd{font-size:40px;font-weight:700;line-height:1.05;letter-spacing:-.02em;font-variant-numeric:tabular-nums;margin-top:4px}
.brief dl.figures dd small{font-size:13px;font-weight:400;letter-spacing:0;margin-top:6px}
.brief h2{font-size:15px;line-height:1.3;border-top:2px solid var(--ink);padding-top:8px;margin:28px 0 8px}
.brief h2 .n{color:var(--accent);font-family:var(--bm);margin-right:8px}
.brief .st{font-weight:700}.brief .st.ok,.brief .st.warn{color:var(--ink)}.brief .st.bad{color:var(--accent)}
@media(min-width:760px){.brief>section{grid-column:span 2}.brief dl.figures{grid-template-columns:repeat(4,minmax(0,1fr))}}
`,
};

/**
 * The CSS a brief page passes to ui.page() for a theme: the shared layout for the repaired markup,
 * then the theme's own, with the font's @font-face rules (fontFaces) first when it's designed.
 */
export function briefThemeCss(theme: BriefTheme, fontFaces = ""): string {
  if (theme === "plain") return BASE;
  return `${fontFaces}${BASE}${designed(THEME_TOKENS[theme])}${CSS[theme]}`;
}
