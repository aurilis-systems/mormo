import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { kvGet, kvSet, type DB } from "../db.js";
import { log } from "../log.js";
import { escapeHtml as esc, tailnetPeer, type Pages } from "../pages.js";
import type { Bot } from "./bot.js";
import { OWNER, type Passkeys } from "./passkey.js";
import { HOME as PORTAL_HOME, type Portal } from "../portal.js";
import { links } from "../ui/index.js";
import { qrSvg } from "./qr.js";
import { formatTime } from "../time.js";
import type { Signer } from "./signer.js";

// The trading bot's dashboard at /bot/, on the tailnet pages server only, behind a signed link
// (pages.signedLink) like the other private pages. Reading it shows the address, balances,
// position, trades and P&L. Every control (Start, Pause, Kill, Withdraw, changing the
// withdrawal address, the one-time key export) needs a fresh passkey assertion over a challenge
// bound to that exact action. Changing the withdrawal address also needs the owner's approval
// code over Mormo's channel before it takes effect.
//
// A portal user (src/portal.ts) signs in at /bot/login with their own passkey and lands on the
// portal's home. One with the bot area gets the same page through a session cookie instead of
// the signed link, with only Start, Pause, Kill and Withdraw. allowedFor() is checked when a challenge is issued and again when it's redeemed,
// and the assertion must come from that user's own passkey, so hiding the other buttons is
// only cosmetic.

const MAX_BODY = 16 * 1024;
const PATH = "/bot/";
export const WITHDRAW_CHANGE_TTL = 30 * 60_000;

export interface BotWeb {
  db: DB;
  /** Without a bot only enrollment and portal sign-in are served here. */
  bot?: Bot;
  signer?: Signer;
  passkeys: Passkeys;
  pages: Pages;
  /** Ask the owner (by code, over the channel) to approve a passkey-confirmed address change. */
  requestWithdrawChange: (changeId: string, address: string) => void;
  /** Tell the conversation what happened (no secrets). */
  record: (text: string) => void;
  /** Second users' sessions and audit; without it only the owner's signed link works. */
  portal?: Portal;
  now?: () => number;
}

function headers(nonce?: string): Record<string, string> {
  return {
    "Content-Security-Policy": `default-src 'none'; ${nonce ? `script-src 'nonce-${nonce}'; ` : ""}style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    "Cache-Control": "no-store, no-cache, must-revalidate, private, max-age=0",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow",
  };
}

function json(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { ...headers(), "Content-Type": "application/json" }).end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

const CLIENT = `
const b64u=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const unb=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
async function post(u,b){const r=await fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});const j=await r.json();if(!r.ok)throw new Error(j.error||r.status);return j;}
function say(t){document.getElementById('out').textContent=t;}`;

function page(title: string, nonce: string, body: string, script: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>
body{font:15px/1.5 -apple-system,system-ui,sans-serif;max-width:52rem;margin:1.5rem auto;padding:0 1rem;color:#1d1d1f;background:#fff}
@media(prefers-color-scheme:dark){body{color:#e8e8ea;background:#121214}a{color:#8ab4ff}td,th{border-color:#333!important}}
table{border-collapse:collapse;width:100%;font-size:.9rem}td,th{border:1px solid #ddd;padding:.3rem .45rem;text-align:left}
code{font:13px ui-monospace,monospace;word-break:break-all}button{font:inherit;padding:.45rem .9rem;margin:.2rem}
.warn{color:#b3261e}.meta{color:#888;font-size:.85rem}#out{white-space:pre-wrap;font-weight:600}</style></head><body><h1>${esc(title)}</h1>${body}
<p id="out"></p><script nonce="${nonce}">${CLIENT}${script}</script></body></html>`;
}

const num = (v: unknown, d = 2) => (typeof v === "number" ? v.toFixed(d) : "–");
// UTC only: portal users see this page too, and shouldn't learn the owner's city from it.
const time = (ms: unknown) => (typeof ms === "number" ? formatTime(ms, "UTC") : "–");

/** What a portal user may do from the dashboard. Everything else is the owner's alone. */
const PORTAL_PURPOSES = new Set(["start", "pause", "kill", "withdraw"]);
/** Action names the audit may repeat; anything else from a request is logged as "unknown". */
const PORTAL_ACTION_NAMES = new Set(["start", "pause", "kill", "withdraw", "export", "set_withdraw"]);

export function allowedFor(user: string, purpose: string): boolean {
  return user === OWNER || PORTAL_PURPOSES.has(purpose);
}

/** The routes' state once there is a bot. */
type LiveBot = BotWeb & { bot: Bot; signer: Signer };
const hasBot = (w: BotWeb): w is LiveBot => !!w.bot && !!w.signer;

async function dashboard(w: LiveBot, user: string): Promise<string> {
  const owner = user === OWNER;
  const nonce = randomBytes(16).toString("base64");
  const snap = await w.bot.snapshot();
  const address = w.signer.address;
  const bal = snap.balances as Record<string, number> | undefined;
  const run = snap.run as Record<string, number | null> | undefined;
  const trades = w.bot.trades(50);
  const rows = trades
    .map((t) => {
      const link = t.tx_hash ? `<a href="https://etherscan.io/tx/${esc(String(t.tx_hash))}" rel="noreferrer">tx</a>` : t.order_uid ? `<a href="https://explorer.cow.fi/orders/${esc(String(t.order_uid))}" rel="noreferrer">order</a>` : "";
      return `<tr><td>${time(t.placed_at)}</td><td>${esc(String(t.side))}</td><td>${esc(String(t.reason))}</td><td>${esc(String(t.status))}</td><td>${num(t.price)}</td><td>${num(t.fee_usd)}</td><td>${t.pnl_usd === null ? "" : num(t.pnl_usd)}</td><td>${link}</td></tr>`;
    })
    .join("");
  const body = address
    ? `<p>Status: <b>${esc(String(snap.status))}</b>${snap.reason ? ` (${esc(String(snap.reason))})` : ""}${snap.ends_at ? `, run ends ${time(snap.ends_at)}` : ""}${snap.closing_out ? ", closing out to USDC" : ""}</p>
<h2>Deposit</h2><p><code>${esc(address)}</code> (Ethereum mainnet: ETH or USDC)</p>${qrSvg(`ethereum:${address}`, 5)}
${
      // The owner's other wallets and the withdrawal address stay off a portal user's page.
      owner
        ? `<p class="warn">Fund it from an exchange or a fresh address, never from mysafe.eth, mywallet.eth or another watched wallet: that would link them on chain. Keep at least ${w.bot.limitsInUse.gasReserveEth} ETH for gas.</p>
<p>Withdrawals go only to <code>${esc(w.signer.withdrawAddress ?? "–")}</code>.</p>`
        : `<p>Withdrawals go only to the owner's fixed address.</p>`
    }
<h2>Balances</h2><p>${bal ? `${num(bal.eth, 5)} ETH, ${num(bal.weth, 5)} WETH, ${num(bal.usdc)} USDC; ETH ${num(bal.eth_usd)}; equity $${num(bal.equity_usd)}` : esc(String(snap.balances_error ?? "unavailable"))}</p>
<p>Position: ${snap.position ? `long from $${num((snap.position as { entry_price: number }).entry_price)}` : "flat"}${snap.open_order ? `; order open (${esc((snap.open_order as { side: string }).side)})` : ""}</p>
${run ? `<h2>This run</h2><p>P&amp;L $${num(run.pnl_usd)} (${num(run.pnl_pct)}%) vs holding ETH $${num(run.vs_hold_usd)}; ${run.trades} trades, win rate ${run.win_rate_pct ?? "n/a"}${run.win_rate_pct === null ? "" : "%"}, max drawdown ${num(run.max_drawdown_pct)}%; fees $${num(run.fees_usd)}, gas $${num(run.gas_usd)}.</p>` : ""}
${snap.last_skip ? `<p class="meta">Last skip: ${esc(String(snap.last_skip))}</p>` : ""}${snap.last_error ? `<p class="meta">Last error: ${esc(String(snap.last_error))}</p>` : ""}
<h2>Controls</h2><p>Each one asks for your passkey.</p>
<button data-a="start">Start (24h)</button><button data-a="pause">Pause</button><button data-a="kill">Kill → USDC</button><button data-a="withdraw">Withdraw all</button>
${
      owner
        ? `<p><input id="wa" placeholder="new withdrawal address 0x…" size="44"><button data-a="set_withdraw">Change withdrawal address</button> <span class="meta">(also needs your approval code from Mormo)</span></p>
${w.signer.exported ? `<p class="meta">The key was exported once already.</p>` : `<p><button data-a="export">Export private key (once, for backup)</button></p>`}
<p class="meta">Passkeys enrolled: ${w.passkeys.enrolled}</p><p id="key"></p>`
        : `<p class="meta">Signed in as ${esc(user)}. Every action is logged and sent to the owner.</p><nav>${links((w.portal?.nav(user) ?? []).map((n) => ({ label: n.label, href: n.path, current: n.key === "bot" })))}</nav>`
    }
<h2>Trades</h2><table><tr><th>placed</th><th>side</th><th>why</th><th>status</th><th>price</th><th>fee $</th><th>P&amp;L $</th><th></th></tr>${rows}</table>`
    : `<p>The bot isn't set up yet.${owner ? " Ask Mormo to set it up with your withdrawal address." : ""}</p>`;
  const script = `
document.querySelectorAll('button[data-a]').forEach(b=>b.onclick=async()=>{
 const a=b.dataset.a;const arg=a==='set_withdraw'?document.getElementById('wa').value.trim():undefined;
 if(a==='kill'&&!confirm('Kill: cancel orders and sell everything to USDC?'))return;
 if(a==='export'&&!confirm('Show the private key once? It can never be shown again.'))return;
 try{say('Waiting for passkey…');const c=await post('challenge'+location.search,{action:a,arg});
 const cr=await navigator.credentials.get({publicKey:{challenge:unb(c.challenge),rpId:c.rpId,allowCredentials:c.ids.map(i=>({type:'public-key',id:unb(i)})),userVerification:'required',timeout:60000}});
 const r=await post('act'+location.search,{challenge:c.challenge,assertion:{id:cr.id,clientDataJSON:b64u(cr.response.clientDataJSON),authenticatorData:b64u(cr.response.authenticatorData),signature:b64u(cr.response.signature)}});
 if(r.key){const k=document.getElementById('key');k.textContent='Private key (write it down offline now; it will not be shown again): '+r.key;}
 say(r.message||'Done.');}catch(e){say('Failed: '+e.message);}});`;
  return page("Trading bot", nonce, body, script);
}

function enrollPage(token: string, user: string): string {
  const nonce = randomBytes(16).toString("base64");
  const body = `<p>Register a passkey (Face ID, Touch ID or a security key) with Mormo${user === OWNER ? "" : ` as ${esc(user)}`}. This link works once.</p><button id="go">Register passkey</button>`;
  const done = user === OWNER ? "Passkey registered. You can close this page." : `Passkey registered. Sign in at ${PATH}login`;
  const script = `
document.getElementById('go').onclick=async()=>{try{
 const c=await post(${JSON.stringify(`${PATH}enroll/${token}`)},{step:'begin'});
 const cr=await navigator.credentials.create({publicKey:{challenge:unb(c.challenge),rp:{id:c.rpId,name:'Mormo'},user:{id:crypto.getRandomValues(new Uint8Array(16)),name:${JSON.stringify(user)},displayName:${JSON.stringify(user)}},pubKeyCredParams:[{type:'public-key',alg:-7},{type:'public-key',alg:-8},{type:'public-key',alg:-257}],authenticatorSelection:{userVerification:'required',residentKey:'preferred'},attestation:'none',timeout:120000}});
 const pk=cr.response.getPublicKey();if(!pk)throw new Error('this browser does not expose the public key');
 await post(${JSON.stringify(`${PATH}enroll/${token}`)},{step:'finish',challenge:c.challenge,registration:{id:cr.id,clientDataJSON:b64u(cr.response.clientDataJSON),authenticatorData:b64u(cr.response.getAuthenticatorData()),publicKey:b64u(pk),alg:cr.response.getPublicKeyAlgorithm()}});
 say(${JSON.stringify(done)});}catch(e){say('Failed: '+e.message);}};`;
  return page("Register a passkey", nonce, body, script);
}

function loginPage(): string {
  const nonce = randomBytes(16).toString("base64");
  const body = `<p>Sign in with the passkey you registered.</p><button id="go">Sign in</button>`;
  const script = `
document.getElementById('go').onclick=async()=>{try{
 const c=await post(${JSON.stringify(`${PATH}login`)},{step:'begin'});
 const cr=await navigator.credentials.get({publicKey:{challenge:unb(c.challenge),rpId:c.rpId,allowCredentials:c.ids.map(i=>({type:'public-key',id:unb(i)})),userVerification:'required',timeout:60000}});
 await post(${JSON.stringify(`${PATH}login`)},{step:'finish',challenge:c.challenge,assertion:{id:cr.id,clientDataJSON:b64u(cr.response.clientDataJSON),authenticatorData:b64u(cr.response.authenticatorData),signature:b64u(cr.response.signature)}});
 location.href=${JSON.stringify(PORTAL_HOME)};}catch(e){say('Failed: '+e.message);}};`;
  return page("Sign in", nonce, body, script);
}

/** Purposes a challenge can carry. The argument is fixed when the challenge is issued. */
export function purposeFor(action: string, arg: unknown, signer: Signer): string {
  switch (action) {
    case "start":
    case "pause":
    case "kill":
    case "withdraw":
    case "export":
      return action;
    case "set_withdraw":
      return `set_withdraw:${signer.checkWithdrawTarget(String(arg ?? ""))}`;
    default:
      throw new Error("unknown action");
  }
}

/** Run what a verified challenge was issued for. */
export async function runPurpose(w: LiveBot, purpose: string): Promise<{ message: string; key?: string }> {
  if (purpose === "start") return { message: await w.bot.start() };
  if (purpose === "pause") return { message: await w.bot.pause() };
  if (purpose === "kill") return { message: await w.bot.kill("kill switch (dashboard)") };
  if (purpose === "withdraw") return { message: await w.bot.withdraw() };
  if (purpose === "export") {
    const key = w.signer.exportOnce();
    w.record("The owner exported the trading bot's private key once from the dashboard (passkey-checked). You never see it.");
    return { message: "Exported. This was the only time.", key };
  }
  if (purpose.startsWith("set_withdraw:")) {
    const address = purpose.slice("set_withdraw:".length);
    const id = randomBytes(6).toString("hex");
    kvSet(w.db, "bot.withdraw_change", JSON.stringify({ id, address, at: (w.now ?? Date.now)() }));
    w.requestWithdrawChange(id, address);
    return { message: `Passkey OK. Mormo has texted you an approval code; the change takes effect when you approve it there.` };
  }
  throw new Error("unknown action");
}

/** A passkey-confirmed withdrawal-address change, if one is pending and fresh. */
export function pendingWithdrawChange(w: Pick<BotWeb, "db" | "now">, id: string): string | undefined {
  const raw = kvGet(w.db, "bot.withdraw_change");
  if (!raw) return undefined;
  const c = JSON.parse(raw) as { id: string; address: string; at: number };
  if (c.id !== id || (w.now ?? Date.now)() - c.at > WITHDRAW_CHANGE_TTL) return undefined;
  return c.address;
}

export async function handleBot(w: BotWeb, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith(PATH)) return false;
  if (!tailnetPeer(req.socket.remoteAddress ?? "")) {
    req.resume();
    res.writeHead(403).end();
    return true;
  }
  try {
    const enroll = /^\/bot\/enroll\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);
    if (enroll) {
      const token = enroll[1]!;
      if (req.method === "GET") {
        const user = w.passkeys.enrollUser(token);
        if (!user) return void res.writeHead(410, { ...headers(), "Content-Type": "text/plain" }).end("This link has expired or was used. Ask for a new one."), true;
        const html = enrollPage(token, user);
        res.writeHead(200, { ...headers(html.match(/nonce="([^"]+)"/)![1]), "Content-Type": "text/html; charset=utf-8" });
        return void res.end(html), true;
      }
      const b = (await readBody(req)) as { step?: string; challenge?: string; registration?: never };
      if (b.step === "begin") {
        const challenge = w.passkeys.registrationChallenge(token);
        if (!challenge) return json(res, 410, { error: "link expired or used" }), true;
        return json(res, 200, { challenge, rpId: w.passkeys.rpId }), true;
      }
      if (b.step === "finish" && b.challenge && b.registration) {
        const user = w.passkeys.register(b.challenge, b.registration);
        if (user === OWNER) w.record("The owner registered a passkey.");
        else w.portal?.audit(user, "registered a passkey", "done");
        return json(res, 200, { ok: true }), true;
      }
      return json(res, 400, { error: "bad request" }), true;
    }

    // Portal sign-in: a passkey assertion from a portal user's own credential buys a session.
    // The owner's passkeys can't sign in here; the owner uses the signed link.
    if (url.pathname === `${PATH}login` && w.portal) {
      if (req.method === "GET") {
        const html = loginPage();
        res.writeHead(200, { ...headers(html.match(/nonce="([^"]+)"/)![1]), "Content-Type": "text/html; charset=utf-8" });
        return void res.end(html), true;
      }
      const b = (await readBody(req)) as { step?: string; challenge?: string; assertion?: never };
      if (b.step === "begin") return json(res, 200, { challenge: w.passkeys.challenge("login"), rpId: w.passkeys.rpId, ids: w.passkeys.portalCredentialIds() }), true;
      if (b.step === "finish" && b.challenge && b.assertion) {
        const { purpose, user } = w.passkeys.verifyAny(b.challenge, b.assertion);
        if (purpose !== "login" || user === OWNER) return json(res, 403, { error: "not a portal sign-in" }), true;
        const cookie = w.portal.signIn(user);
        w.portal.audit(user, "signed in", "done");
        res.writeHead(200, { ...headers(), "Content-Type": "application/json", "Set-Cookie": cookie }).end(JSON.stringify({ ok: true }));
        return true;
      }
      return json(res, 400, { error: "bad request" }), true;
    }

    if (!hasBot(w)) {
      req.resume();
      res.writeHead(404, headers()).end();
      return true;
    }
    // Whose request this is: the owner's signed link wins; otherwise a live portal session whose
    // user has the bot area (checked here as well as by the pages server's guard).
    const user = w.pages.checkSigned(PATH, url.searchParams.get("k")) ? OWNER : w.portal?.session(req, "bot");
    if (!user) {
      req.resume();
      res.writeHead(404, headers()).end();
      return true;
    }
    if (req.method === "GET" && url.pathname === PATH) {
      const html = await dashboard(w, user);
      res.writeHead(200, { ...headers(html.match(/nonce="([^"]+)"/)![1]), "Content-Type": "text/html; charset=utf-8" });
      return void res.end(html), true;
    }
    if (req.method === "POST" && url.pathname === `${PATH}challenge`) {
      if (!w.passkeys.enrolledFor(user)) return json(res, 400, { error: "no passkey enrolled; ask Mormo for an enrollment link" }), true;
      const b = (await readBody(req)) as { action?: string; arg?: unknown };
      const action = String(b.action ?? "");
      if (!allowedFor(user, action)) {
        w.portal?.audit(user, `tried an owner-only action (${PORTAL_ACTION_NAMES.has(action) ? action : "unknown"})`, "refused");
        return json(res, 403, { error: "only the owner can do that" }), true;
      }
      const purpose = purposeFor(action, b.arg, w.signer);
      return json(res, 200, { challenge: w.passkeys.challenge(purpose), rpId: w.passkeys.rpId, ids: w.passkeys.credentialIds(user) }), true;
    }
    if (req.method === "POST" && url.pathname === `${PATH}act`) {
      const b = (await readBody(req)) as { challenge?: string; assertion?: never };
      if (!b.challenge || !b.assertion) return json(res, 400, { error: "bad request" }), true;
      // The assertion must be this user's own passkey, and the purpose theirs to run.
      const purpose = w.passkeys.verify(b.challenge, b.assertion, user);
      if (!allowedFor(user, purpose)) {
        w.portal?.audit(user, "tried an owner-only action", "refused");
        return json(res, 403, { error: "only the owner can do that" }), true;
      }
      if (user === OWNER) {
        const out = await runPurpose(w, purpose);
        if (purpose !== "export") w.record(`Trading bot dashboard (passkey): ${purpose}. ${out.message}`);
        return json(res, 200, out), true;
      }
      try {
        const out = await runPurpose(w, purpose);
        w.portal?.audit(user, purpose, "done");
        return json(res, 200, out), true;
      } catch (e) {
        w.portal?.audit(user, purpose, "failed");
        throw e;
      }
    }
    req.resume();
    res.writeHead(404, headers()).end();
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.warn("bot web: request failed", { path: url.pathname, error: msg.slice(0, 200) });
    if (!res.headersSent) json(res, 400, { error: msg.slice(0, 200) });
    return true;
  }
}
