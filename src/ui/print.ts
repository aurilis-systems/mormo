import { TOKENS } from "./style.js";

const { mute, rule, link, bad } = TOKENS.light;

/**
 * The look of an exported PDF (src/pdf-export.ts): black on white whatever the page's theme,
 * 10.5pt, on US Letter with page numbers. Only the fonts every PDF reader has, so none are
 * embedded. The renderer repeats a table's <thead> on each page.
 */
export const PRINT_CSS = `@page{size:letter;margin:0.75in;@bottom-center{content:"Page " counter(page) " of " counter(pages);font-family:Helvetica,sans-serif;font-size:8.5pt;color:${mute}}}
body{margin:0;font-family:Helvetica,Arial,sans-serif;font-size:10.5pt;line-height:1.45;color:black;overflow-wrap:anywhere}
h1{font-size:18pt;line-height:1.25;margin:0 0 6pt}h2{font-size:13.5pt;line-height:1.3;margin:16pt 0 5pt}h3{font-size:11.5pt;line-height:1.3;margin:12pt 0 4pt}
h1,h2,h3{break-after:avoid}
p{margin:0 0 7pt}ul,ol{margin:0 0 7pt;padding-left:18pt}li{margin:0 0 3pt}
.meta{color:${mute};font-size:9pt}.err{color:${bad}}a[href]{color:${link}}
code,pre,.mono{font-family:Courier,monospace;font-size:9.5pt}
pre{white-space:pre-wrap;margin:0 0 7pt;padding:6pt;border:1px solid ${rule}}
blockquote{margin:0 0 7pt;padding-left:9pt;border-left:2pt solid ${rule}}
hr{border:0;border-top:1px solid ${rule};margin:12pt 0}
table{border-collapse:collapse;width:100%;margin:0 0 9pt}thead{display:table-header-group}tr{break-inside:avoid}
th,td{padding:3pt 8pt 3pt 0;text-align:left;vertical-align:top;border-bottom:1px solid ${rule}}th{border-bottom-color:${mute}}
th.r,td.r{text-align:right}
svg{display:block;width:400pt;margin:6pt 0}`;
