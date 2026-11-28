// The one stylesheet for Mormo's private pages: the brief design's tokens and the components
// built on them (docs/design-system.md). Pages never define colors of their own; they use the
// classes below, or var(--…) in the little page-specific CSS they pass to page(). A test fails
// if a hex color shows up anywhere in src/ outside src/ui/ (test/design-system.test.ts).
//
// Inline only: the pages server's CSP loads nothing, so there are no web fonts. Inter and
// Berkeley Mono are used when the device has them, the system faces otherwise.

/** The brief design's colors, light and dark. ok/warn/bad read on both, so dark keeps them. */
export const TOKENS = {
  light: { bg: "#f4f1ea", ink: "#1a1a1a", mute: "#6f6a60", rule: "#d9d3c6", card: "#fbf9f4", acc: "#e5481e", ok: "#2f8f5b", warn: "#c98a10", bad: "#d23b2a" },
  dark: { bg: "#121211", ink: "#ece8df", mute: "#8d887d", rule: "#2b2a27", card: "#1a1918", acc: "#ff6a3d" },
} as const;

const vars = (t: Record<string, string>) =>
  Object.entries(t)
    .map(([k, v]) => `--${k}:${v}`)
    .join(";");

export const SANS = `Inter,-apple-system,system-ui,"Helvetica Neue",Arial,sans-serif`;
export const MONO = `"Berkeley Mono",ui-monospace,SFMono-Regular,Menlo,monospace`;

/** Below this width a page is laid out for a phone: tables collapse to rows, no column headers. */
export const PHONE_MAX = 700;

// Sizes are px, not rem, so a page looks the same whatever the browser's base size.
// Rows are 44px tall at least (tap targets). Text that could be long is cut to one line with an
// ellipsis rather than wrapping a row to three; only errors and free-text details wrap. Nothing
// is wider than the screen: long unbroken strings break anywhere, code and logs wrap or scroll
// inside their own box.
export const UI_CSS = `
:root{${vars(TOKENS.light)};--sans:${SANS};--mono:${MONO};color-scheme:light dark}
@media(prefers-color-scheme:dark){:root{${vars(TOKENS.dark)}}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 var(--sans);overflow-wrap:anywhere}
@media(min-width:${PHONE_MAX}px){body{font-size:16px}}
a{color:var(--acc)}p{margin:6px 0}
.mono,code,.pill,.top,.nav,.sec,.meta,.row .m,.stats,.foot,.empty,th,dt,.chip,.pager{font-family:var(--mono)}
code{font-size:.85em}
.wrap{max-width:680px;margin:0 auto;padding:0 16px calc(32px + env(safe-area-inset-bottom))}
.top{display:flex;justify-content:space-between;align-items:center;gap:12px;min-height:44px;font-size:12px;letter-spacing:.04em;color:var(--mute);border-bottom:1px solid var(--rule)}
.top a{color:var(--ink);text-decoration:none}.top span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.nav{position:sticky;top:0;z-index:1;overflow-x:auto;padding-top:env(safe-area-inset-top);background:var(--bg);border-bottom:1px solid var(--rule);font-size:12px;letter-spacing:.04em}
.nav .wrap{display:flex;padding-bottom:0}.nav a{display:flex;align-items:center;min-height:44px;padding:0 10px;color:var(--mute);text-decoration:none;white-space:nowrap;border-bottom:2px solid transparent}
.nav a:first-child{padding-left:0}.nav a[aria-current]{color:var(--ink);border-bottom-color:var(--acc)}
h1{font-size:22px;line-height:1.25;font-weight:650;letter-spacing:-.01em;margin:16px 0 4px}
.lede{color:var(--mute);margin:0 0 4px}
.sec{display:flex;gap:8px;align-items:baseline;margin:28px 0 0;padding-bottom:8px;border-bottom:1px solid var(--rule);font-size:11.5px;font-weight:500;line-height:1.2;letter-spacing:.08em;text-transform:uppercase;color:var(--mute)}
.sec .n{color:var(--acc)}.sec .x{margin-left:auto;text-transform:none;letter-spacing:.02em}
ul.rows{list-style:none;margin:0;padding:0}ul.rows>li{border-bottom:1px solid var(--rule)}
.row{display:block;min-height:44px;padding:11px 0;color:inherit;text-decoration:none}
.row .l{display:flex;align-items:baseline;gap:12px}
.row .t{flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row .m{flex:none;display:flex;align-items:baseline;gap:8px;font-size:12px;color:var(--mute);white-space:nowrap}
.row .d{display:block;margin-top:2px;font-size:13px;color:var(--mute);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row .d.err,.row .d.wrap{white-space:normal}
a.row:active .t,a.row:hover .t{text-decoration:underline}
.err,.c-bad{color:var(--bad)}.c-ok{color:var(--ok)}.c-warn{color:var(--warn)}.c-mute,.meta{color:var(--mute)}.meta{font-size:12px}
.pill{display:inline-block;padding:0 7px;border:1px solid currentColor;border-radius:9px;font-size:11px;font-weight:500;line-height:16px;letter-spacing:.03em;white-space:nowrap;overflow-wrap:normal;color:var(--mute)}
.pill.ok{color:var(--ok)}.pill.warn{color:var(--warn)}.pill.bad{color:var(--bad)}.pill.acc{color:var(--acc)}
dl.kv{margin:0}dl.kv>div{display:flex;align-items:baseline;justify-content:space-between;gap:12px;min-height:44px;padding:11px 0;border-bottom:1px solid var(--rule)}
dt{flex:none;font-size:11.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--mute)}dd{margin:0;min-width:0;text-align:right}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));gap:1px;margin:12px 0 0;border-bottom:1px solid var(--rule)}
.stats>div{padding:6px 0 10px}.stats b{display:block;font-size:20px;font-weight:500;line-height:1.2}.stats span{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:var(--mute)}
table.tbl{border-collapse:collapse;width:100%}
.tbl th{padding:8px 8px 6px 0;font-size:11px;font-weight:500;letter-spacing:.06em;text-transform:uppercase;color:var(--mute);text-align:left;white-space:nowrap;border-bottom:1px solid var(--rule)}
.tbl td{padding:10px 8px 10px 0;height:44px;vertical-align:baseline;border-bottom:1px solid var(--rule);white-space:nowrap;overflow-wrap:normal}
.tbl td:not(.w){font:12px var(--mono);color:var(--mute)}.tbl td.w{width:100%;white-space:normal;overflow-wrap:anywhere}
.tbl .r{text-align:right}
@media(max-width:${PHONE_MAX - 0.02}px){.tbl thead{display:none}.tbl,.tbl tbody{display:block}
.tbl tr{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 10px;min-height:44px;padding:11px 0;border-bottom:1px solid var(--rule)}
.tbl td{display:block;height:auto;padding:0;border:0}.tbl td:empty{display:none}
.tbl td.w{order:-1;flex:1 1 0;width:auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tbl td.x{order:9;flex-basis:100%;white-space:normal;font-family:var(--sans);font-size:13px}}
.empty{margin:0;padding:12px 0;font-size:12px;color:var(--mute);border-bottom:1px solid var(--rule)}
.unk{color:var(--warn)}
.foot{margin-top:32px;padding-top:10px;border-top:1px solid var(--rule);font-size:11px;letter-spacing:.04em;color:var(--mute);display:flex;flex-wrap:wrap;gap:4px 14px}
.foot a{color:var(--mute);display:inline-flex;align-items:center;min-height:44px}
pre{font:12px/1.4 var(--mono);white-space:pre-wrap;overflow-wrap:anywhere;max-width:100%;max-height:24rem;overflow-y:auto;margin:8px 0;padding:10px;background:var(--card);border:1px solid var(--rule);border-radius:4px}
details>summary{display:flex;align-items:center;min-height:44px;cursor:pointer;font:12px var(--mono);color:var(--mute)}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0}
.chip{display:inline-flex;align-items:center;min-height:32px;padding:0 10px;border:1px solid var(--rule);border-radius:16px;font-size:12px;color:var(--ink);text-decoration:none}
.chip[aria-current]{background:var(--ink);border-color:var(--ink);color:var(--bg)}.chip[title=Remove]:after{content:"\\00a0×"}
form.filters{display:grid;gap:8px;padding:4px 0 12px;border-bottom:1px solid var(--rule)}
fieldset{border:0;margin:0;padding:0}legend{padding:0;font:11.5px var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--mute)}
form label{display:inline-flex;align-items:center;gap:6px;min-height:44px;margin-right:14px;white-space:nowrap}
input[type=checkbox],input[type=radio]{width:18px;height:18px;margin:0;accent-color:var(--acc)}
.pager{display:flex;justify-content:space-between;align-items:center;gap:12px;font-size:12px;color:var(--mute)}.pager a{display:inline-flex;align-items:center;min-height:44px}
button,input,select{font:inherit;color:inherit}
button{min-height:44px;padding:0 18px;border:1px solid var(--ink);border-radius:4px;background:var(--ink);color:var(--bg)}
input[type=search],input[type=date],select{min-height:44px;padding:0 10px;max-width:100%;border:1px solid var(--rule);border-radius:4px;background:var(--card)}
input[type=search]{width:100%}
`;
