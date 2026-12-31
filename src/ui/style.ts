// The one stylesheet for Mormo's private pages: a plain document, the way rendered markdown looks
// (docs/design-system.md). Pages never define colors of their own; they use the elements and the
// few classes below, or var(--…) in the little page-specific CSS they pass to page(). A test
// fails if a hex color shows up anywhere in src/ outside src/ui/ (test/design-system.test.ts).
//
// Inline only: the pages server's CSP loads nothing, so there are no web fonts, only the
// device's own sans and mono faces.

/**
 * Black on white, or light grey on near-black when the device is dark. One grey for secondary
 * text, one for rules, blue links, and red kept for real errors. The only other color is a
 * status word's: green for done, amber for waiting or under way (.st-ok, .st-warn; .st-bad is red).
 */
export const TOKENS = {
  light: { bg: "#ffffff", ink: "#000000", mute: "#666666", rule: "#cccccc", link: "#0645ad", bad: "#c00000", ok: "#1a7f37", warn: "#9a6700" },
  dark: { bg: "#111111", ink: "#dddddd", mute: "#999999", rule: "#444444", link: "#8ab4f8", bad: "#ff7b72", ok: "#3fb950", warn: "#d29922" },
} as const;

const vars = (t: Record<string, string>) =>
  Object.entries(t)
    .map(([k, v]) => `--${k}:${v}`)
    .join(";");

export const SANS = `-apple-system,system-ui,"Segoe UI",Roboto,Helvetica,Arial,sans-serif`;
export const MONO = `ui-monospace,SFMono-Regular,Menlo,Consolas,monospace`;

/**
 * The first thing in UI_CSS. A page carries it exactly when it is built on this stylesheet, so a
 * test can check every renderer's output for it (test/style-guide.test.ts).
 */
export const STYLE_MARKER = "/*mormo-style*/";

// Everything wraps: titles, details and long unbroken strings, so nothing is cut off and the page
// never scrolls sideways on a phone. The exceptions scroll inside their own box: a table too wide
// for the screen (.tw) and a long log (pre). Labels and numbers (the nav, muted lines, code, ids,
// numeric columns) are in Berkeley Mono where the page loads it (fontFaceCss, src/brief-font.ts),
// else the device's mono. The nav's links are tall enough to tap on a phone; it stays on top while the
// page scrolls, and a section with more tabs than fit scrolls them sideways in their own row.
export const UI_CSS = `${STYLE_MARKER}
:root{${vars(TOKENS.light)};--sans:${SANS};--mono:${MONO};--lm:"Berkeley Mono",${MONO};color-scheme:light dark}
@media(prefers-color-scheme:dark){:root{${vars(TOKENS.dark)}}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 var(--sans);overflow-wrap:anywhere}
.wrap{max-width:760px;margin:0 auto;padding:12px 16px calc(32px + env(safe-area-inset-bottom))}
a{color:var(--link);text-decoration:underline}
h1{font-size:28px;line-height:1.25;margin:16px 0 8px}h2{font-size:22px;line-height:1.3;margin:32px 0 8px}h3{font-size:18px;line-height:1.3;margin:24px 0 8px}
p{margin:8px 0}ul,ol{margin:8px 0;padding-left:24px}li{margin:4px 0}
hr{border:0;border-top:1px solid var(--rule);margin:24px 0}
blockquote{margin:8px 0;padding-left:12px;border-left:3px solid var(--rule)}
.meta{color:var(--mute);font-family:var(--lm);font-size:14px}.err{color:var(--bad)}
.st-ok{color:var(--ok)}.st-warn{color:var(--warn)}
nav{display:flex;font-family:var(--lm);font-size:15px;border-bottom:1px solid var(--rule)}
nav a{flex:none;padding:12px 0;color:var(--mute);text-decoration:none;white-space:nowrap}
nav a[aria-current]{color:var(--ink);font-weight:bold;text-decoration:underline;text-underline-offset:6px;text-decoration-thickness:2px}
nav[aria-label=sections]{position:sticky;top:0;z-index:5;justify-content:space-between;background:var(--bg);margin:-12px 0 0;padding-top:env(safe-area-inset-top)}
nav[aria-label=tabs]{gap:20px;font-size:14px;overflow-x:auto;scrollbar-width:none;padding-right:28px;mask-image:linear-gradient(to right,black calc(100% - 28px),transparent)}
nav [data-count]{color:var(--warn);font-weight:bold}[hidden]{display:none!important}
@media(min-width:600px){nav[aria-label=sections]{justify-content:flex-start;gap:28px}}
summary:hover,nav a:hover{color:var(--ink)}:focus-visible{outline:2px solid var(--link);outline-offset:2px}
code,pre,.mono,td.r{font-family:var(--lm)}code{font-size:.9em}
pre{font-size:13px;line-height:1.4;white-space:pre-wrap;overflow-wrap:anywhere;max-height:24rem;overflow:auto;margin:8px 0;padding:8px;border:1px solid var(--rule)}
.tw{overflow-x:auto;margin:8px 0}
table{border-collapse:collapse}th,td{padding:4px 12px 4px 0;text-align:left;vertical-align:top;border-bottom:1px solid var(--rule);overflow-wrap:normal}
th{border-bottom-color:var(--mute)}th.r,td.r{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
details{margin:8px 0}summary{cursor:pointer}
fieldset{border:0;margin:8px 0;padding:0}legend{padding:0;font-weight:bold}
form label{display:inline-block;margin-right:16px}
button,input,select{font:inherit}input[type=search]{width:100%}
img{max-width:100%}
`;
