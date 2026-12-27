import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DB } from "./db.js";
import { log } from "./log.js";
import { formatTime } from "./time.js";
import { maskCodes } from "./cli.js";
import { select, type PendingAction, type Selection } from "./agent/actions.js";
import { OWNER, type Assertion, type Passkeys } from "./bot/passkey.js";
import type { Channel } from "./channels/types.js";

// The chat panel on the owner's app home: the same one conversation Mormo has with the owner
// over Signal, not a thread of its own. Every text Mormo sends the owner, on any channel, is
// logged here before it goes out (recordTo), and so is every message the owner sends, from any
// channel; the panel reads that log. A message typed in the app goes into the same handler as
// one from Signal (main.ts's inbound), so it is owner input with the same time stamp, and its
// reply goes out on Signal as always and shows up here.
//
// Approvals show inline. Approve needs a fresh passkey assertion (user verification required),
// not just the session: the challenge is bound to the batch, the items it approves and a digest
// of each item as stored, and the server runs the approval it stored with the challenge, through
// the same path a typed "yes CODE" takes. The claim in src/agent/actions.ts decides, so whichever
// of the app and Signal answers first wins. Deny needs only the session: it can't cause a side
// effect. The browser never sees an approval code: codes are masked in every message here, and
// a code typed into the app approves nothing (main.ts answers it with a pointer to the buttons).
//
// Who may use it: the routes sit behind the app's requireSession (tailnet peer, private host, a
// live owner session) and check the user is the owner again here; a portal user's cookie never
// gets past the pages server's guard. Every state-changing request needs an Origin of exactly
// the app's origin and a JSON body, because the session cookie is SameSite=Lax and Mormo
// publishes pages on other hosts of the same site. Sends are rate limited.
//
// Nothing is kept on the phone: messages are fetched over the tailnet into the page, and the
// service worker (there so the app installs on the home screen) caches nothing.

export const CHAT_SCHEMA = `
-- The conversation as the owner sees it: what they sent and what Mormo sent them, in order.
CREATE TABLE IF NOT EXISTS chat_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  role TEXT NOT NULL,
  via TEXT NOT NULL,
  text TEXT NOT NULL,
  files INTEGER NOT NULL DEFAULT 0
);
`;

export const CHAT_PATH = "/app/chat/";
export const MANIFEST_PATH = "/app/manifest.webmanifest";
export const SW_PATH = "/app/sw.js";
/** The challenge purpose prefix for an app approval; never a sign-in or a bot action. */
export const APPROVE_PURPOSE = "chat_approve";
/** What one message from the app may carry, as the CLI. */
export const MAX_TEXT = 8000;
/** Sends allowed per minute: plenty for typing, too few to flood the conversation. */
export const SEND_LIMIT = 12;
/** How much history the panel opens with. */
const HISTORY = 100;
const MAX_BODY = 32 * 1024;

export type ChatRole = "owner" | "mormo";
export interface ChatRow {
  id: number;
  at: number;
  role: ChatRole;
  via: string;
  text: string;
  files: number;
}

export class ChatLog {
  private typingSince = 0;

  constructor(
    private db: DB,
    private now: () => number = Date.now,
  ) {
    db.exec(CHAT_SCHEMA);
  }

  add(role: ChatRole, via: string, text: string, files = 0): number {
    return Number(this.db.prepare("INSERT INTO chat_log(at, role, via, text, files) VALUES(?, ?, ?, ?, ?)").run(this.now(), role, via, text, files).lastInsertRowid);
  }

  /** Rows after `after` in order; with none given, the latest `max`. */
  since(after = 0, max = HISTORY): ChatRow[] {
    if (after > 0) return this.db.prepare("SELECT id, at, role, via, text, files FROM chat_log WHERE id > ? ORDER BY id LIMIT ?").all(after, max) as unknown as ChatRow[];
    return (this.db.prepare("SELECT id, at, role, via, text, files FROM chat_log ORDER BY id DESC LIMIT ?").all(max) as unknown as ChatRow[]).reverse();
  }

  setTyping(on: boolean): void {
    this.typingSince = on ? this.now() : 0;
  }

  /** Whether Mormo is working on a reply. A turn left "typing" by a crash stops counting after 5 minutes. */
  typing(): boolean {
    return this.typingSince > 0 && this.now() - this.typingSince < 5 * 60_000;
  }
}

/**
 * The channel everything uses, with each text logged before it is sent: the app has it even
 * when Signal is down, and the channel itself is unchanged. (A reply the CLI alone gets, while
 * the owner is talking there, never reaches the channel and isn't logged.)
 */
export function recordTo(chatLog: ChatLog, channel: Channel): Channel {
  return {
    name: channel.name,
    start: (onMessage) => channel.start(onMessage),
    send: async (text, files) => {
      try {
        chatLog.add("mormo", channel.name, text, files?.length ?? 0);
      } catch (e) {
        log.warn("app chat: couldn't log an outbound message", { error: String(e) });
      }
      await channel.send(text, files);
    },
    available: channel.available ? () => channel.available!() : undefined,
    typing: async (on) => {
      chatLog.setTyping(on);
      await channel.typing?.(on);
    },
    stop: () => channel.stop(),
  };
}

export interface ChatDeps {
  log: ChatLog;
  passkeys: Passkeys;
  baseUrl: string;
  tz: string;
  pending: (now: number) => PendingAction[];
  /** The owner's message from the app, into the same handler as Signal's. */
  say: (text: string) => void;
  /** Run an approval the owner just signed with their passkey, as a typed "yes CODE" would. */
  approve: (code: string, pick?: Selection) => void;
  decline: (code: string) => void;
  now?: () => number;
}

type Route = (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>, user: string) => Promise<void>;

/** What the panel shows of an open batch: never its code. */
export interface ApprovalView {
  batch: number;
  expires: string;
  items: { item: number; summary: string }[];
}

/** What a challenge is bound to: each item's row, tool, hash and input as stored now. */
export function batchDigest(items: PendingAction[]): string {
  const h = createHash("sha256");
  for (const a of [...items].sort((x, y) => x.item - y.item)) h.update(JSON.stringify([a.id, a.tool, a.hash ?? "", a.input, a.expires_at])).update("\n");
  return h.digest("base64url").slice(0, 32);
}

export function approvePurpose(batch: number, except: number[], digest: string): string {
  return `${APPROVE_PURPOSE}:${batch}:${except.join(".")}:${digest}`;
}

function parsePurpose(p: string): { batch: number; except: number[]; digest: string } | undefined {
  const m = /^chat_approve:(\d+):((?:\d+(?:\.\d+)*)?):([A-Za-z0-9_-]{32})$/.exec(p);
  if (!m) return undefined;
  return { batch: Number(m[1]), except: m[2] ? m[2].split(".").map(Number) : [], digest: m[3]! };
}

export class AppChat {
  private sends: number[] = [];
  private now: () => number;

  constructor(private d: ChatDeps) {
    this.now = d.now ?? Date.now;
  }

  private get origin(): string {
    return new URL(this.d.baseUrl).origin;
  }

  /** Open approvals by batch, codes left out, summaries masked as the messages are. */
  approvals(now = this.now()): ApprovalView[] {
    const pending = this.d.pending(now);
    const open = pending.map((a) => a.code);
    const byBatch = new Map<number, PendingAction[]>();
    for (const a of pending) byBatch.set(a.batch, [...(byBatch.get(a.batch) ?? []), a]);
    return [...byBatch].map(([batch, items]) => ({
      batch,
      expires: `expires ${formatTime(items[0]!.expires_at, this.d.tz)}`,
      items: items.sort((x, y) => x.item - y.item).map((a) => ({ item: a.item, summary: maskCodes(a.summary, open) })),
    }));
  }

  /** History after `after`, codes masked, times in the owner's format. */
  messages(after: number, now = this.now()) {
    const open = this.d.pending(now).map((a) => a.code);
    return this.d.log.since(after).map((r) => ({
      id: r.id,
      role: r.role,
      time: formatTime(r.at, this.d.tz),
      text: maskCodes(r.text, open) + (r.files ? `\n(${r.files} file${r.files === 1 ? "" : "s"} attached; not shown here yet)` : ""),
    }));
  }

  /** Whether a send fits the rate limit; counts it if so. */
  private allowSend(now: number): boolean {
    this.sends = this.sends.filter((t) => now - t < 60_000);
    if (this.sends.length >= SEND_LIMIT) return false;
    this.sends.push(now);
    return true;
  }

  /** A state-changing request from the app's own page: exact Origin, JSON body, not cross-site. */
  private sameOrigin(req: IncomingMessage): boolean {
    const site = req.headers["sec-fetch-site"];
    return req.headers.origin === this.origin && /^application\/json\b/i.test(req.headers["content-type"] ?? "") && (site === undefined || site === "same-origin");
  }

  /** /app/chat/*, behind requireSession. */
  handle: Route = async (req, res, url, headers, user) => {
    const reply = (code: number, body: unknown) => void res.writeHead(code, { ...headers, "Content-Type": "application/json" }).end(JSON.stringify(body));
    // requireSession admits only the owner today; this keeps chat the owner's if that changes.
    if (user !== OWNER) {
      req.resume();
      return reply(403, { error: "only the owner can use chat" });
    }
    const path = url.pathname.slice(CHAT_PATH.length);
    try {
      if (req.method === "GET" && path === "messages") {
        req.resume();
        const after = Math.max(0, Math.floor(Number(url.searchParams.get("after")) || 0));
        const now = this.now();
        return reply(200, { messages: this.messages(after, now), approvals: this.approvals(now), typing: this.d.log.typing(), passkey: this.d.passkeys.enrolled > 0 });
      }
      if (req.method !== "POST" || !["send", "approve", "deny"].includes(path)) {
        req.resume();
        return reply(404, { error: "not found" });
      }
      if (!this.sameOrigin(req)) {
        req.resume();
        log.warn("app chat: refused a request from another origin", { path });
        return reply(403, { error: "wrong origin" });
      }
      const b = (await readBody(req)) as Record<string, unknown>;
      const now = this.now();
      if (path === "send") {
        const text = typeof b.text === "string" ? b.text.trim() : "";
        if (!text) return reply(400, { error: "empty message" });
        if (text.length > MAX_TEXT) return reply(413, { error: `messages are at most ${MAX_TEXT} characters` });
        if (!this.allowSend(now)) return reply(429, { error: "too many messages; wait a minute" });
        this.d.say(text);
        return reply(202, { ok: true });
      }
      const batch = Number(b.batch);
      const items = Number.isInteger(batch) ? this.d.pending(now).filter((a) => a.batch === batch) : [];
      if (path === "deny") {
        if (!items.length) return reply(409, { error: "already answered or expired" });
        log.info("app chat: denied", { batch });
        this.d.decline(items[0]!.code);
        return reply(202, { ok: true });
      }
      // approve
      if (b.step === "begin") {
        if (!items.length) return reply(409, { error: "already answered or expired" });
        if (!this.d.passkeys.enrolled) return reply(400, { error: "no passkey registered; ask Mormo for an app passkey link" });
        const except = Array.isArray(b.except) ? [...new Set(b.except.map(Number))].sort((x, y) => x - y) : [];
        if (except.some((n) => !Number.isInteger(n))) return reply(400, { error: "bad selection" });
        const sel = select(items, except.length ? { except } : {});
        if ("error" in sel) return reply(400, { error: sel.error.replace(/Reply "no [^"]*" to cancel it\./, "Use Deny to cancel it.") });
        const challenge = this.d.passkeys.challenge(approvePurpose(batch, except, batchDigest(items)));
        return reply(200, { challenge, rpId: this.d.passkeys.rpId, ids: this.d.passkeys.credentialIds(OWNER) });
      }
      if (b.step === "finish" && typeof b.challenge === "string" && b.assertion && typeof b.assertion === "object") {
        let purpose: string;
        try {
          // Only the owner's passkey, with user verification, over a challenge still live and unused.
          purpose = this.d.passkeys.verify(b.challenge, b.assertion as Assertion, OWNER);
        } catch (e) {
          log.warn("app chat: approval assertion refused", { error: String(e).slice(0, 200) });
          return reply(403, { error: "passkey check failed; nothing was approved" });
        }
        const p = parsePurpose(purpose);
        if (!p) return reply(403, { error: "not an approval" });
        // What runs is what the challenge was issued for, looked up again now; the body names nothing.
        const live = this.d.pending(this.now()).filter((a) => a.batch === p.batch);
        if (!live.length) return reply(409, { error: "already answered or expired" });
        if (batchDigest(live) !== p.digest) return reply(409, { error: "the approval changed since you opened it; nothing was done" });
        log.info("app chat: approved with a passkey", { batch: p.batch, except: p.except.length });
        this.d.approve(live[0]!.code, p.except.length ? { except: p.except } : undefined);
        return reply(202, { ok: true });
      }
      return reply(400, { error: "bad request" });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.warn("app chat: request failed", { path, error: msg.slice(0, 200) });
      if (!res.headersSent) reply(400, { error: msg.slice(0, 200) });
    }
  };

  /** The home page's CSP with the panel's script: by nonce, plus the service worker and manifest. */
  pageHeaders(nonce: string): Record<string, string> {
    return {
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; img-src data: 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "Cache-Control": "no-store",
    };
  }

  /** The panel for the home page: markup, the script (allowed by `nonce`) and its head tags. */
  panel(client: string): { nonce: string; html: string } {
    const nonce = randomBytes(16).toString("base64");
    return { nonce, html: `${PANEL}<script nonce="${nonce}">${client}${PANEL_SCRIPT}</script>` };
  }
}

/** The PWA's head tags: installable on the home screen, with the logo the pages server serves. */
export const PWA_HEAD = `<link rel="manifest" href="${MANIFEST_PATH}"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Mormo">`;

/** Plain, as the rest of the app: text that wraps, a scrolling history, nothing boxed. */
export const PANEL_CSS = `.msg{white-space:pre-wrap;margin:0 0 12px}#log{max-height:60vh;overflow-y:auto}#text{display:block;width:100%;box-sizing:border-box;font:inherit;font-size:16px;margin:4px 0 8px}.appr{margin:0 0 16px}`;

const PANEL = `<h2>Chat</h2><div id="approvals"></div><div id="log" aria-live="polite"></div><p id="typing" class="meta" hidden>Mormo is typing…</p>
<form id="say"><label for="text" class="meta">Message Mormo</label><textarea id="text" rows="3" autocomplete="off"></textarea><button id="send" type="submit">Send</button></form>`;

// The client: every message is text (textContent), https links the only markup made from it.
const PANEL_SCRIPT = `
const API=${JSON.stringify(CHAT_PATH)};
let after=0,shown='',first=true,timer,typing=false;
const $=i=>document.getElementById(i);
function el(t,c,x){const e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e;}
function body(t){const f=document.createDocumentFragment();let last=0;for(const m of t.matchAll(/https:\\/\\/[^\\s<>"']*[^\\s<>"'.,;:!?)]/g)){f.append(t.slice(last,m.index));const a=el('a',null,m[0]);a.href=m[0];a.target='_blank';a.rel='noopener noreferrer';f.append(a);last=m.index+m[0].length;}f.append(t.slice(last));return f;}
function addMsgs(ms){const l=$('log');const near=l.scrollHeight-l.scrollTop-l.clientHeight<80;for(const m of ms){const p=el('p','msg');p.append(el('span','meta',(m.role==='owner'?'you':'Mormo')+' · '+m.time),el('br'),body(m.text));l.append(p);after=Math.max(after,m.id);}if(ms.length&&(near||first))l.scrollTop=l.scrollHeight;first=false;}
function approvals(list){const key=JSON.stringify(list.map(a=>[a.batch,a.items.length]));if(key===shown)return;shown=key;const box=$('approvals');box.textContent='';
 for(const a of list){const d=el('div','appr');d.append(el('p',null,'🔐 Needs your OK · '+a.expires));
  for(const i of a.items){const p=el('p','msg');if(a.items.length>1){const c=el('input');c.type='checkbox';c.checked=true;c.dataset.item=String(i.item);const lb=el('label');lb.append(c,' '+i.item+'. '+i.summary);p.append(lb);}else p.textContent=i.summary;d.append(p);}
  if(a.items.length>1)d.append(el('p','meta','Untick an item to approve all except it.'));
  const ok=el('button',null,'Approve with passkey'),no=el('button',null,'Deny');ok.addEventListener('click',()=>approve(a.batch,d,ok));no.addEventListener('click',()=>deny(a.batch,no));d.append(ok,' ',no);box.append(d);}}
async function approve(batch,d,btn){btn.disabled=true;try{
 const except=[...d.querySelectorAll('input[type=checkbox]')].filter(c=>!c.checked).map(c=>Number(c.dataset.item));
 const c=await post(API+'approve',{step:'begin',batch,except});
 const cr=await navigator.credentials.get({publicKey:{challenge:unb(c.challenge),rpId:c.rpId,allowCredentials:c.ids.map(i=>({type:'public-key',id:unb(i)})),userVerification:'required',timeout:60000}});
 await post(API+'approve',{step:'finish',challenge:c.challenge,assertion:{id:cr.id,clientDataJSON:b64u(cr.response.clientDataJSON),authenticatorData:b64u(cr.response.authenticatorData),signature:b64u(cr.response.signature)}});
 say('Approved. Mormo is on it.');shown='';poll();}catch(e){say('Not approved: '+e.message);}finally{btn.disabled=false;}}
async function deny(batch,btn){btn.disabled=true;try{await post(API+'deny',{batch});say('Denied.');shown='';poll();}catch(e){say('Not denied: '+e.message);}finally{btn.disabled=false;}}
async function poll(){clearTimeout(timer);try{const r=await fetch(API+'messages?after='+after,{headers:{accept:'application/json'}});
 if(r.redirected||r.status===401){location.href='/app/login';return;}
 const j=await r.json();addMsgs(j.messages);approvals(j.approvals);typing=!!j.typing;$('typing').hidden=!typing;}catch(e){}
 timer=setTimeout(poll,document.hidden?15000:typing?1500:3000);}
$('say').addEventListener('submit',async e=>{e.preventDefault();const t=$('text').value.trim();if(!t)return;const b=$('send');b.disabled=true;
 try{await post(API+'send',{text:t});$('text').value='';say('');poll();}catch(e){say('Not sent: '+e.message);}finally{b.disabled=false;}});
$('text').addEventListener('keydown',e=>{if(e.key==='Enter'&&(e.metaKey||e.ctrlKey))$('say').requestSubmit();});
document.addEventListener('visibilitychange',()=>{if(!document.hidden)poll();});
if('serviceWorker' in navigator)navigator.serviceWorker.register(${JSON.stringify(SW_PATH)},{scope:'/'}).catch(()=>{});
poll();`;

/** The web app manifest. Named colors: hex belongs to src/ui alone. */
export const MANIFEST = JSON.stringify({
  name: "Mormo",
  short_name: "Mormo",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "white",
  theme_color: "white",
  icons: [
    { src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
    { src: "/favicon.svg", sizes: "any", type: "image/svg+xml" },
  ],
});

/**
 * The service worker. It is there so the app installs; it caches nothing and hands every request
 * to the network, so no message, approval or page is ever stored on the phone. Old caches, should
 * any exist, are deleted. A page that can't load (Tailscale off) gets a plain offline note.
 */
export const SERVICE_WORKER = `self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.map(n=>caches.delete(n)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{if(e.request.mode!=='navigate')return;e.respondWith(fetch(e.request).catch(()=>new Response('<!DOCTYPE html><meta name="viewport" content="width=device-width"><title>Mormo</title><p>Mormo is reachable only over the tailnet. Check that Tailscale is connected, then reload.</p>',{headers:{'content-type':'text/html; charset=utf-8'}})));});
`;

/** The manifest and the service worker, served without a session (neither holds anything private). */
export function pwaFile(path: string): { type: string; body: string; headers?: Record<string, string> } | undefined {
  if (path === MANIFEST_PATH) return { type: "application/manifest+json", body: MANIFEST };
  if (path === SW_PATH)
    return {
      type: "text/javascript; charset=utf-8",
      body: SERVICE_WORKER,
      // Its scope is the whole app, from "/"; its own fetches stay on this origin.
      headers: { "Service-Worker-Allowed": "/", "Content-Security-Policy": "default-src 'none'; connect-src 'self'" },
    };
  return undefined;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("bad request");
  return v;
}
