// The chat app's client: join with an invite link, sign in with a passkey, send and receive
// 1:1 messages encrypted in this browser (e2e.js). History and keys live only in this browser's
// IndexedDB; the server only ever relays ciphertext. Everything is built with textContent, never
// innerHTML, so nothing a user sends can become markup.

import { generateIdentity, open, publicKeys, safetyNumber, seal } from "./e2e.js";

const $ = (id) => document.getElementById(id);
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

// ── Local storage: IndexedDB ────────────────────────────────────────────────

let dbp;
function db() {
  dbp ??= new Promise((resolve, reject) => {
    const r = indexedDB.open("chat", 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore("identity"); // key: username → { dh, sig } CryptoKeyPairs (non-extractable)
      d.createObjectStore("contacts"); // key: "me/them" → { username, dh, sig } as first seen
      d.createObjectStore("messages", { autoIncrement: true }).createIndex("chat", "chat");
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}

async function idb(store, mode, f) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(store, mode);
    const req = f(tx.objectStore(store));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  });
}
const get = (store, key) => idb(store, "readonly", (s) => s.get(key));
const put = (store, value, key) => idb(store, "readwrite", (s) => s.put(value, key));

// ── Server calls ────────────────────────────────────────────────────────────

async function call(path, body) {
  const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || `error ${r.status}`), { status: r.status, reason: data.reason });
  return data;
}

function show(id) {
  for (const s of document.querySelectorAll("main > section")) s.hidden = s.id !== id;
}
function say(id, text) {
  $(id).textContent = text;
}

const REASONS = {
  invite: "This invite link has been used, revoked or has expired. Ask for a new one.",
  taken: "Someone just took that name. Pick another; your invite still works.",
  reserved: "That name is reserved. Pick another.",
  format: "3 to 20 characters: letters, digits and _.",
  passkey: "The passkey couldn't be checked. Try again.",
  challenge: "That took too long. Try again.",
  keys: "This browser couldn't make its keys. Try a current browser.",
};

// ── Joining with an invite ──────────────────────────────────────────────────

async function join(token) {
  show("join");
  const input = $("username");
  let timer;
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (!input.value) return say("name-status", "");
      const r = await call("/api/username-available", { username: input.value }).catch(() => ({}));
      say("name-status", r.available ? "Available" : REASONS[r.reason] ?? "");
    }, 300);
  });
  $("join-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    say("join-status", "");
    try {
      // Sent as typed: the server checks for plain ASCII before lowercasing, and lowercasing here
      // first could turn a look-alike (the Kelvin sign) into an ASCII letter.
      const username = input.value;
      const opts = await call("/api/enroll/options", { token });
      const cred = await navigator.credentials.create({
        publicKey: {
          challenge: unb64u(opts.challenge),
          rp: opts.rp,
          user: { id: crypto.getRandomValues(new Uint8Array(16)), name: username, displayName: username },
          pubKeyCredParams: [-7, -8, -257].map((alg) => ({ type: "public-key", alg })),
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
          attestation: "none",
        },
      });
      const identity = await generateIdentity();
      const r = cred.response;
      const out = await call("/api/enroll", {
        token,
        challenge: opts.challenge,
        username,
        registration: {
          id: cred.id,
          clientDataJSON: b64u(r.clientDataJSON),
          authenticatorData: b64u(r.getAuthenticatorData()),
          publicKey: b64u(r.getPublicKey()),
          alg: r.getPublicKeyAlgorithm(),
        },
        keys: await publicKeys(identity),
      });
      await put("identity", identity, out.username);
      history.replaceState(null, "", "/"); // drop the used token from the address bar
      start(out.username);
    } catch (err) {
      say("join-status", REASONS[err.reason] ?? "That didn't work. Try again.");
    }
  });
}

// ── Signing in ──────────────────────────────────────────────────────────────

async function login() {
  show("login");
  $("login-button").onclick = async () => {
    say("login-status", "");
    try {
      const opts = await call("/api/login/options", {});
      const cred = await navigator.credentials.get({
        publicKey: { challenge: unb64u(opts.challenge), rpId: opts.rpId, userVerification: "required" },
      });
      const r = cred.response;
      const out = await call("/api/login", {
        challenge: opts.challenge,
        assertion: { id: cred.id, clientDataJSON: b64u(r.clientDataJSON), authenticatorData: b64u(r.authenticatorData), signature: b64u(r.signature) },
      });
      start(out.username);
    } catch {
      say("login-status", "Sign-in didn't work. Try again.");
    }
  };
}

// ── Chatting ────────────────────────────────────────────────────────────────

let me;
let identity;
let peer;

/**
 * A contact's keys: pinned the first time we see them. If the server later hands out different
 * keys (a re-enrolled account, or a server swapping keys), say so and refuse until the user accepts.
 */
async function contact(username, { confirmChange }) {
  const server = await call(`/api/users/${encodeURIComponent(username)}/keys`);
  const key = `${me}/${server.username}`;
  const pinned = await get("contacts", key);
  if (pinned && (pinned.dh !== server.dh || pinned.sig !== server.sig)) {
    if (!confirmChange || !confirm(`${server.username}'s keys have changed. This happens when they move to a new device, or if someone is intercepting. Compare safety numbers before trusting it. Accept the new keys?`)) {
      throw new Error("key changed");
    }
  }
  if (!pinned || pinned.dh !== server.dh || pinned.sig !== server.sig) await put("contacts", server, key);
  return server;
}

function bubble(m) {
  const li = document.createElement("li");
  li.className = m.dir;
  const t = document.createElement("span");
  t.textContent = m.text;
  const when = document.createElement("time");
  when.textContent = new Date(m.at).toLocaleString();
  li.append(t, when);
  return li;
}

async function openChat(username) {
  const them = await contact(username, { confirmChange: true });
  peer = them.username;
  say("peer", peer);
  const mine = await publicKeys(identity);
  say("safety", `Safety number: ${await safetyNumber({ username: me, sig: mine.sig }, { username: peer, sig: them.sig })}`);
  const list = $("messages");
  list.replaceChildren();
  const all = await idb("messages", "readonly", (s) => s.index("chat").getAll(`${me}/${peer}`));
  for (const m of all) list.append(bubble(m));
  show("chat");
  $("text").focus();
}

async function send(text) {
  const them = await contact(peer, { confirmChange: true });
  const at = Date.now();
  const ciphertext = await seal({ from: me, to: them.username, text, at }, identity, them);
  await call("/api/messages", { to: them.username, ciphertext });
  const m = { chat: `${me}/${them.username}`, dir: "out", text, at };
  await put("messages", m);
  $("messages").append(bubble(m));
}

async function receive() {
  for (;;) {
    let msgs = [];
    try {
      msgs = (await call("/api/inbox?wait=1")).messages;
    } catch (e) {
      if (e.status === 401) return login();
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    const done = [];
    for (const d of msgs) {
      try {
        const sender = await contact(d.from, { confirmChange: false });
        const m = await open(d.ciphertext, { from: sender.username, to: me }, identity, sender);
        const row = { chat: `${me}/${sender.username}`, dir: "in", text: m.text, at: m.at };
        await put("messages", row);
        if (peer === sender.username) $("messages").append(bubble(row));
        else say("notice", `New message from ${sender.username}`);
      } catch {
        say("notice", `A message from ${d.from} couldn't be verified or read, and was dropped.`);
      }
      done.push(d.id);
    }
    if (done.length) await call("/api/ack", { ids: done }).catch(() => {});
  }
}

async function start(username) {
  me = username;
  identity = await get("identity", me);
  say("me", me);
  if (!identity) {
    show("nokeys");
    return;
  }
  show("home");
  receive();
}

$("new-chat").addEventListener("submit", async (e) => {
  e.preventDefault();
  say("notice", "");
  try {
    await openChat($("to").value);
  } catch (err) {
    say("notice", err.message === "key changed" ? "Not opened: their keys changed and weren't accepted." : "No such user.");
  }
});
$("composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("text").value;
  if (!text.trim()) return;
  try {
    await send(text);
    $("text").value = "";
  } catch (err) {
    say("chat-status", err.message === "key changed" ? "Not sent: their keys changed and weren't accepted." : "Not sent. Try again.");
  }
});
$("back").addEventListener("click", () => {
  peer = undefined;
  show("home");
});
$("logout").addEventListener("click", async () => {
  await call("/api/logout", {}).catch(() => {});
  location.reload();
});

// The invite token is in the fragment, which the browser never sends to the server or Caddy.
const token = location.pathname === "/join" ? location.hash.slice(1) : "";
if (token) join(token);
else
  call("/api/me")
    .then((r) => start(r.username))
    .catch(() => login());

if (/iPhone|iPad/.test(navigator.userAgent) && !navigator.standalone) $("ios").hidden = false;
