import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type { AppAuth } from "./app.js";
import { log } from "./log.js";
import { escapeHtml as esc } from "./ui/esc.js";
import { PRINT_CSS } from "./ui/print.js";

// The "Export PDF" button on the owner's private pages: APOD, briefs, reports and vault docs. The
// PDF is made in the owner's browser by bloodpdf (WebAssembly, pinned in package-lock.json), so
// nothing on the page goes anywhere. This process only hands out the package's two files as bytes:
// it never imports or runs them, and a test checks that.
//
// The files are behind the app's sign-in and checked against the hashes below on every request,
// so a changed package is refused instead of run on a page with private content.
//
// The button is added to a page's finished HTML by the private routes. The renderers don't know
// about it, so the public copies of the same pages (public /apod, shared pages) can't get it.

export const PDF_PATH = "/pdf/";
const PACKAGE_DIR = fileURLToPath(new URL("../node_modules/bloodpdf/", import.meta.url));

/** The only files served, with the sha256 each must have. A new version of the package needs new hashes here. */
export const PDF_FILES: Readonly<Record<string, { type: string; sha256: string }>> = {
  "bloodpdf.wasm": { type: "application/wasm", sha256: "65fbd66e6ebf14f7840dbe59b1f25099d9005efc9b99742726b29d643924847b" },
  "index.mjs": { type: "text/javascript; charset=utf-8", sha256: "6abd8548f51acb019e84077a5a7128d96081a2ab531d923e045b54d0c14584ab" },
};

/** The renderer's files for a signed-in owner. Register it for PDF_PATH. dir is for tests. */
export function pdfRoute(auth: Pick<AppAuth, "requireSession">, dir = PACKAGE_DIR) {
  const serve = auth.requireSession((req, res, url, headers) => {
    req.resume();
    if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { ...headers, Allow: "GET, HEAD" }).end();
    const name = url.pathname.slice(PDF_PATH.length);
    const file = Object.hasOwn(PDF_FILES, name) ? PDF_FILES[name] : undefined;
    if (!file) return void res.writeHead(404, headers).end("not found\n");
    let body: Buffer;
    try {
      body = readFileSync(`${dir}/${name}`);
    } catch (e) {
      log.error("pdf: can't read a bloodpdf file", { file: name, error: String(e) });
      return void res.writeHead(503, headers).end("unavailable\n");
    }
    // The bytes hashed are the bytes sent: read once, not cached, so a change on disk is caught.
    const got = createHash("sha256").update(body).digest("hex");
    if (got !== file.sha256) {
      log.error("pdf: bloodpdf file doesn't match its pinned hash, not served", { file: name, want: file.sha256, got });
      return void res.writeHead(503, headers).end("unavailable\n");
    }
    res.writeHead(200, { ...headers, "Content-Type": file.type, "Content-Length": String(body.length) }).end(req.method === "HEAD" ? undefined : body);
  });
  return async (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
    await serve(req, res, url, headers);
    return true;
  };
}

export interface PdfDoc {
  /** First in the filename: "brief", "apod". */
  kind: string;
  title: string;
  /** YYYY-MM-DD, for the filename. */
  date?: string;
  /** A muted line above the title, in place of the page's own first line, which is links. */
  line?: string;
}

/** "brief-2026-11-13-friday-dentist-3pm.pdf". Letters of any script stay; anything a filesystem might mind goes. */
export function pdfFileName(d: PdfDoc): string {
  const slug = (s: string) => s.toLowerCase().replace(/['’]/g, "").replace(/[^\p{L}\p{M}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
  const title = [...slug(d.title)].slice(0, 60).join("").replace(/-+$/, "");
  // A title that is the date already doesn't say it twice.
  return `${[d.kind, d.date, title === d.date ? "" : title].filter(Boolean).join("-")}.pdf`;
}

/**
 * A finished private page (ui.page) with the button, and the CSP it needs: the page's own policy
 * plus this one script by nonce, WebAssembly, and fetches from this host for the two files. The
 * script goes in the head, before anything a model or a third party wrote, so no unclosed tag in
 * the content can swallow it and reuse its nonce.
 */
export function withPdfExport(html: string, csp: string, d: PdfDoc): { html: string; csp: string } {
  const nonce = randomBytes(16).toString("base64");
  const button = `<p id="pdf-export" class="meta"><button type="button" data-title="${esc(d.title)}" data-name="${esc(pdfFileName(d))}" data-line="${esc(d.line ?? "")}">Export PDF</button> <span role="status"></span></p>`;
  const wrap = '<div class="wrap">';
  return {
    // Replacers are functions: a "$" in the text would mean something in a replacement string.
    html: html.replace("</head>", () => `<script type="module" nonce="${nonce}">${PDF_CLIENT}</script></head>`).replace(wrap, () => wrap + button),
    csp: `${csp}; script-src 'nonce-${nonce}' 'wasm-unsafe-eval'; connect-src 'self'`,
  };
}

/**
 * The page's script. It copies the page's content, leaves out what only works on screen, turns
 * each picture into a data: URI and hands the lot to the renderer.
 *
 * Pictures are drawn from the ones the page is already showing, not fetched again, so the page's
 * own img-src still decides what can be in the PDF. A picture from another host couldn't be read
 * back anyway. Links to this host are dropped: they carry signing keys, and a PDF gets passed on.
 *
 * latin(): the built-in fonts only have Western letters, and the renderer prints "?" for anything
 * else without a word, so a true minus sign would read "?5". Common signs get a plain spelling,
 * emoji go, and the owner is told when something was lost.
 */
export const PDF_CLIENT = `
const bar=document.querySelector('#pdf-export'),btn=bar.querySelector('button'),out=bar.querySelector('span');
const CSS=${JSON.stringify(PRINT_CSS)};
const text=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const PLAIN={'\\u2212':'-','\\u2010':'-','\\u2011':'-','\\u2192':'-&gt;','\\u2190':'&lt;-','\\u2191':'up','\\u2193':'down','\\u2264':'&lt;=','\\u2265':'&gt;=','\\u2248':'~','\\u2260':'!=','\\u2713':'[ok]','\\u2714':'[ok]','\\u2717':'[no]','\\u2718':'[no]','\\u02bc':'\\u2019','\\u2032':'\\u2019','\\u2033':'\\u201d','\\ufe0f':'','\\u200b':'','\\u200d':'','\\u2060':'','\\ufeff':''};
function latin(s){
 let lost=false;
 const t=s.normalize('NFC').replace(/[^\\x00-\\xff\\u20ac\\u201a\\u0192\\u201e\\u2026\\u2020\\u2021\\u02c6\\u2030\\u0160\\u2039\\u0152\\u017d\\u2018\\u2019\\u201c\\u201d\\u2022\\u2013\\u2014\\u02dc\\u2122\\u0161\\u203a\\u0153\\u017e\\u0178]/gu,c=>{
  if(c in PLAIN)return PLAIN[c];
  if(/\\s/.test(c))return' ';
  lost=true;return/\\p{Extended_Pictographic}/u.test(c)?'':'?';
 });
 return{t,lost};
}
class Plain extends Error{}
async function picture(img){
 await img.decode();
 const w=img.naturalWidth,h=img.naturalHeight;if(!w||!h)throw new Error('no picture');
 const k=Math.min(1,2000/Math.max(w,h)),c=document.createElement('canvas');
 c.width=Math.max(1,Math.round(w*k));c.height=Math.max(1,Math.round(h*k));
 const g=c.getContext('2d');g.fillStyle='white';g.fillRect(0,0,c.width,c.height);g.drawImage(img,0,0,c.width,c.height);
 const f=Math.min(0.75,504/w,560/h);
 return{src:c.toDataURL('image/jpeg',0.9),style:'width:'+(w*f).toFixed(1)+'pt;height:'+(h*f).toFixed(1)+'pt'};
}
async function content(){
 const live=bar.parentElement,copy=live.cloneNode(true);let missing=0;
 const from=[...live.querySelectorAll('img')],to=[...copy.querySelectorAll('img')];
 for(let i=0;i<from.length;i++){
  const alt=from[i].getAttribute('alt')||'';
  try{const p=await picture(from[i]),n=document.createElement('img');n.setAttribute('src',p.src);n.setAttribute('style',p.style);n.setAttribute('alt',alt);to[i].replaceWith(n);}
  catch{missing++;to[i].replaceWith('[picture'+(alt?': '+alt:'')+']');}
 }
 const own=copy.querySelector('#pdf-export'),top=own.nextElementSibling;
 if(top&&top.matches('p.meta'))top.remove();
 for(const f of copy.querySelectorAll('footer'))if(f.previousElementSibling?.matches('hr'))f.previousElementSibling.remove();
 own.remove();
 for(const e of copy.querySelectorAll('nav,footer,button,input,select,textarea,script,style,link,meta,iframe,object,embed,video,audio'))e.remove();
 for(const d of copy.querySelectorAll('details'))d.setAttribute('open','');
 for(const a of copy.querySelectorAll('a[href]'))if(!/^(https?|mailto):$/.test(a.protocol)||a.host===location.host)a.removeAttribute('href');
 return{html:copy.innerHTML,missing};
}
async function run(){
 const r=await fetch('${PDF_PATH}bloodpdf.wasm',{redirect:'manual'});
 if(r.type==='opaqueredirect')throw new Plain('Sign in to Mormo in this browser, then try again.');
 if(!r.ok)throw new Plain("PDF export isn't available right now.");
 const wasm=new Uint8Array(await r.arrayBuffer());
 const{createEngine}=await import('${PDF_PATH}index.mjs');
 const{html,missing}=await content(),d=btn.dataset,body=latin((d.line?'<p class="meta">'+text(d.line)+'</p>':'')+html);
 const doc='<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>'+text(d.title)+'</title><style>'+CSS+'</style></head><body>'+body.t+'</body></html>';
 const engine=await createEngine(wasm);let pdf;
 try{pdf=engine.render(doc,{pageSize:'Letter',margin:'0.75in'});}finally{engine.dispose();}
 const u=URL.createObjectURL(new Blob([pdf],{type:'application/pdf'})),a=document.createElement('a');
 a.href=u;a.download=d.name;document.body.append(a);a.click();a.remove();
 setTimeout(()=>URL.revokeObjectURL(u),60000);
 return[missing&&(missing===1?'a picture':missing+' pictures'),body.lost&&'some symbols or letters'].filter(Boolean).join(' and ');
}
btn.addEventListener('click',async()=>{
 btn.disabled=true;out.textContent='Making the PDF…';
 try{const left=await run();out.textContent=left?'Saved, but '+left+" couldn't be included.":'';}
 catch(e){console.error(e);out.textContent=e instanceof Plain?e.message:"Couldn't make the PDF.";}
 btn.disabled=false;
});
`;
