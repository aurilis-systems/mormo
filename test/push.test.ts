import { test } from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { formatAlert } from "../src/alerts/alerts.js";
import type { Channel } from "../src/channels/types.js";
import { allowedEndpoint, encrypt, getMirror, loadVapid, noteFor, preview, PushRouter, setMirror, vapidAuth, WebPush, type Fetch, type Mirror } from "../src/push.js";

// Web Push for the app (src/push.ts): keys kept like secrets, payloads encrypted per RFC 8291,
// subscriptions per device and pruned when dead, and the router that pushes first and keeps
// Signal as the owner's mirror and the fallback.

/** A browser's side of a subscription: its P-256 key and auth secret, and a decrypt as the browser does it. */
function browser(endpoint = `https://web.push.apple.com/${randomBytes(8).toString("hex")}`) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    sub: { endpoint, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") }, expirationTime: null as number | null },
    decrypt(body: Buffer): string {
      // RFC 8188 header: salt(16) rs(4) idlen(1) keyid(idlen), then the record.
      const salt = body.subarray(0, 16);
      assert.equal(body.readUInt32BE(16), 4096);
      const idlen = body[20]!;
      const as = body.subarray(21, 21 + idlen);
      const rec = body.subarray(21 + idlen);
      const ua = ecdh.getPublicKey();
      const ikm = Buffer.from(hkdfSync("sha256", ecdh.computeSecret(as), auth, Buffer.concat([Buffer.from("WebPush: info\0"), ua, as]), 32));
      const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
      const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
      const d = createDecipheriv("aes-128-gcm", cek, nonce);
      d.setAuthTag(rec.subarray(rec.length - 16));
      const plain = Buffer.concat([d.update(rec.subarray(0, rec.length - 16)), d.final()]);
      assert.equal(plain[plain.length - 1], 2, "a single, last record");
      return plain.subarray(0, -1).toString("utf8");
    },
  };
}

function setup(status: (url: string) => number = () => 201) {
  const home = mkdtempSync(join(tmpdir(), "mormo-push-"));
  const db = openDb(home);
  let now = Date.UTC(2026, 11, 30, 9);
  const sent: { url: string; headers: Record<string, string>; body: Buffer }[] = [];
  const fetch: Fetch = async (url, init) => {
    sent.push({ url, headers: init.headers, body: init.body });
    return { status: status(url) };
  };
  const vapid = loadVapid(join(home, "secrets", "vapid.json"));
  const push = new WebPush({ db, vapid, subject: "https://mormo.example", fetch, now: () => now });
  return { home, db, vapid, push, sent, advance: (ms: number) => (now += ms), now: () => now };
}

test("push: VAPID keys are made once, kept 0600, and sign a JWT the push service can check", () => {
  const s = setup();
  const file = join(s.home, "secrets", "vapid.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(loadVapid(file).publicKey, s.vapid.publicKey, "the same keys on the next start");
  const h = vapidAuth(s.vapid, "https://web.push.apple.com/abc", "https://mormo.example", s.now());
  const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h)!;
  assert.ok(m, h);
  const claims = JSON.parse(Buffer.from(m[2]!, "base64url").toString()) as { aud: string; exp: number; sub: string };
  assert.deepEqual([claims.aud, claims.sub], ["https://web.push.apple.com", "https://mormo.example"]);
  assert.ok(claims.exp * 1000 > s.now() && claims.exp * 1000 <= s.now() + 24 * 3600_000, "expires within a day, as RFC 8292 requires");
  const raw = Buffer.from(m[4]!, "base64url");
  const pub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") }, format: "jwk" });
  assert.ok(verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(m[3]!, "base64url")));
});

test("push: payloads are encrypted per RFC 8291 (aes128gcm) and only the subscriber can read them", () => {
  const b = browser();
  const body = encrypt(Buffer.from('{"title":"Mormo"}'), b.sub.keys.p256dh, b.sub.keys.auth);
  assert.equal(b.decrypt(body), '{"title":"Mormo"}');
  assert.ok(!body.includes(Buffer.from("Mormo")), "no plaintext on the wire");
  // Fresh salt and sender key each time.
  assert.notDeepEqual(encrypt(Buffer.from("x"), b.sub.keys.p256dh, b.sub.keys.auth).subarray(0, 16), encrypt(Buffer.from("x"), b.sub.keys.p256dh, b.sub.keys.auth).subarray(0, 16));
  assert.throws(() => browser().decrypt(body), "another device's keys can't open it");
  assert.throws(() => encrypt(Buffer.from("x"), "AAAA", b.sub.keys.auth), /p256dh/);
});

test("push: subscribing keeps one row per device and refuses anything but a push service", () => {
  const s = setup();
  const a = browser(), b = browser("https://fcm.googleapis.com/fcm/send/xyz");
  assert.equal(s.push.subscribe(a.sub, "iPhone Safari"), true);
  assert.equal(s.push.subscribe(a.sub, "iPhone Safari"), false, "the same device again is an update");
  assert.equal(s.push.subscribe(b.sub, "Mac <b>Chrome</b>"), true);
  assert.equal(s.push.count(), 2);
  assert.equal((s.db.prepare("SELECT device FROM push_subs WHERE endpoint = ?").get(b.sub.endpoint) as { device: string }).device, "Mac bChrome/b", "a device name is plain text");
  for (const e of ["http://web.push.apple.com/x", "https://localhost/x", "https://10.0.0.1/x", "https://web.push.apple.com:8443/x", "https://user@web.push.apple.com/x", "https://push.apple.com.evil.example/x", "not a url"]) {
    assert.equal(allowedEndpoint(e), false, e);
    assert.throws(() => s.push.subscribe({ ...a.sub, endpoint: e }, "x"));
  }
  for (const e of ["https://web.push.apple.com/x", "https://fcm.googleapis.com/fcm/send/x", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://wns2-par02p.notify.windows.com/w/?token=x"]) assert.ok(allowedEndpoint(e), e);
  assert.throws(() => s.push.subscribe({ ...a.sub, keys: { p256dh: a.sub.keys.p256dh, auth: "short" } }, "x"), /keys/);
});

test("push: sending encrypts to each device with VAPID, TTL and urgency, and carries only title, preview and path", async () => {
  const s = setup();
  const a = browser(), b = browser("https://fcm.googleapis.com/fcm/send/xyz");
  s.push.subscribe(a.sub, "iPhone");
  s.push.subscribe(b.sub, "Mac");
  const r = await s.push.send(noteFor("⏰ Call the bank about card 4111 1111 1111 1111 https://bank.example/reset?t=secret", "reminder"));
  assert.deepEqual(r, { delivered: 2, failed: 0, pruned: 0 });
  const toA = s.sent.find((x) => x.url === a.sub.endpoint)!;
  assert.match(toA.headers.Authorization!, /^vapid t=.+, k=/);
  assert.equal(toA.headers["Content-Encoding"], "aes128gcm");
  assert.equal(toA.headers.TTL, "86400");
  assert.equal(toA.headers.Urgency, "normal");
  const payload = JSON.parse(a.decrypt(toA.body)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(payload).sort(), ["body", "title", "url"]);
  assert.equal(payload.title, "Reminder");
  assert.equal(payload.url, "/");
  assert.doesNotMatch(String(payload.body), /4111|https|secret/, "no card numbers or links in the preview");
  assert.match(String(payload.body), /^⏰ Call the bank/);
  assert.equal(b.decrypt(s.sent.find((x) => x.url === b.sub.endpoint)!.body), a.decrypt(toA.body), "each device gets the same note, encrypted to it");
});

test("push: an approval names its batch, never its code or items; an urgent alert is high urgency and keeps its tag", async () => {
  const s = setup();
  const a = browser();
  s.push.subscribe(a.sub, "iPhone");
  const ask = `🔐 Needs your OK (code K7FA)\n1. Send 2 ETH to the cold wallet\n\nReply "yes K7FA" to go ahead or "no K7FA" to cancel.`;
  const note = noteFor(ask, undefined, (c) => (c === "K7FA" ? 12 : undefined));
  assert.deepEqual([note.kind, note.title, note.url, note.tag], ["approval", "Approval waiting", "/app/inbox#batch-12", "approval-12"]);
  await s.push.send(note);
  const p = a.decrypt(s.sent[0]!.body);
  assert.doesNotMatch(p, /K7FA|ETH|wallet/);
  assert.equal(s.sent[0]!.headers.Urgency, "high");
  // A requeue offer has only "yes CODE"; it counts when the code is a real batch.
  assert.equal(noteFor(`Build #4 was interrupted.\nReply "yes K7FA" to requeue it`, "task", () => 3).kind, "approval");
  assert.equal(noteFor(`Say "yes TRAM" if you like`, undefined, () => undefined).kind, "reply");
  const alert = noteFor(formatAlert({ id: 7, severity: "urgent", title: "wallet drained", detail: "0xabc… moved 3 ETH", link: "https://etherscan.io/tx/1" }), "alert");
  // A card's push is its title and its kind and status.
  assert.deepEqual([alert.kind, alert.severity, alert.title, alert.body, alert.url, alert.tag], ["alert", "urgent", "wallet drained", "Alert #7 · urgent", "/app/inbox#alert-7", "alert-7"]);
  assert.equal(noteFor(formatAlert({ id: 8, severity: "notify", title: "rain at 3pm", detail: "" }), "alert").body, "Alert #8 · notify");
  assert.equal(noteFor("Morning. Two meetings.", "brief").title, "Brief");
  assert.equal(noteFor("Sure.").kind, "reply");
});

test("push: previews are short, one line, without links, codes or long numbers", () => {
  const p = preview(`Done (K7FA). Your one-time link: https://mormo.example/app/enroll/abcdef\nCall 4155550123 — or don't.\n${"word ".repeat(40)}`);
  assert.ok(p.length <= 90, p);
  assert.doesNotMatch(p, /K7FA|https|abcdef|4155550123|\n/);
  assert.match(p, /…$/);
  assert.equal(preview("yes K7FA ok"), "ok");
});

test("push: dead subscriptions are pruned: 404 and 410 at once, past their expiry, and ones that keep failing", async () => {
  const gone = browser(), expired = browser(), flaky = browser(), ok = browser();
  const s = setup((url) => (url === gone.sub.endpoint ? 410 : url === flaky.sub.endpoint ? 500 : 201));
  s.push.subscribe(gone.sub, "old phone");
  s.push.subscribe({ ...expired.sub, expirationTime: s.now() + 60_000 }, "old laptop");
  s.push.subscribe(flaky.sub, "flaky");
  s.push.subscribe(ok.sub, "phone");
  s.advance(120_000);
  const r = await s.push.send(noteFor("hi"));
  assert.deepEqual(r, { delivered: 1, failed: 1, pruned: 2 });
  assert.ok(!s.sent.some((x) => x.url === expired.sub.endpoint), "an expired subscription isn't tried");
  assert.equal(s.push.has(gone.sub.endpoint), false);
  assert.equal(s.push.has(expired.sub.endpoint), false);
  assert.equal(s.push.has(flaky.sub.endpoint), true, "a 500 is the service's trouble, not a dead device");
  for (let i = 0; i < 19; i++) await s.push.send(noteFor("hi"));
  assert.equal(s.push.has(flaky.sub.endpoint), false, "twenty failures in a row and it's dropped");
  assert.equal(s.push.has(ok.sub.endpoint), true);
  // 404 is gone too, and a network error is a failure, not a prune.
  const nf = browser();
  const t = setup((url) => (url === nf.sub.endpoint ? 404 : 201));
  t.push.subscribe(nf.sub, "x");
  assert.deepEqual(await t.push.send(noteFor("hi")), { delivered: 0, failed: 0, pruned: 1 });
  const u = new WebPush({ db: t.db, vapid: t.vapid, subject: "https://mormo.example", fetch: async () => Promise.reject(new Error("ECONNRESET")) });
  u.subscribe(browser().sub, "y");
  assert.deepEqual(await u.send(noteFor("hi")), { delivered: 0, failed: 1, pruned: 0 });
  assert.equal(u.count(), 1);
});

test("push: the mirror setting is all by default, and only all, urgent or off", () => {
  const s = setup();
  assert.equal(getMirror(s.db), "all");
  setMirror(s.db, "urgent");
  assert.equal(getMirror(s.db), "urgent");
  assert.throws(() => setMirror(s.db, "some" as Mirror));
  s.db.prepare("UPDATE kv SET value = 'nonsense' WHERE key = 'push.mirror'").run();
  assert.equal(getMirror(s.db), "all", "an unknown value reads as the default");
});

/** The router over a stand-in Signal and push. */
function router(o: { mirror?: Mirror; devices?: number; delivered?: number; pushThrows?: boolean; signalFails?: boolean; appOpen?: boolean } = {}) {
  let now = Date.UTC(2026, 11, 30, 9);
  const signal: string[] = [];
  const pushes: string[] = [];
  let inbound: (() => void) | undefined;
  const adapter: Channel = {
    name: "signal",
    start: async (on) => void (inbound = () => on({ text: "hi", ref: "1", receivedAt: now })),
    send: async (t) => {
      if (o.signalFails) throw new Error("signal-cli down");
      signal.push(t);
    },
    stop: async () => {},
  };
  const state = { mirror: o.mirror ?? "all", appOpen: o.appOpen ?? false };
  const r = new PushRouter(adapter, {
    push: {
      count: () => o.devices ?? 1,
      send: async (n) => {
        if (o.pushThrows) throw new Error("boom");
        pushes.push(`${n.title}: ${n.body}`);
        const d = o.delivered ?? 1;
        return { delivered: d, failed: d ? 0 : 1, pruned: 0 };
      },
    },
    mirror: () => state.mirror,
    appOpen: () => state.appOpen,
    batchOf: () => 5,
    now: () => now,
  });
  return { r, signal, pushes, state, inbound: () => inbound!(), advance: (ms: number) => (now += ms) };
}

const urgent = formatAlert({ id: 3, severity: "urgent", title: "site down", detail: "" });
const critical = formatAlert({ id: 4, severity: "critical", title: "wallet", detail: "" });

test("push router: everything goes out as a push; with mirror all, Signal gets it too", async () => {
  const t = router();
  await t.r.start(() => {});
  await t.r.send("Two meetings today.");
  await t.r.send("⏰ Dentist", undefined, "reminder");
  assert.deepEqual(t.pushes, ["Mormo: Two meetings today.", "Reminder: ⏰ Dentist"]);
  assert.deepEqual(t.signal, ["Two meetings today.", "⏰ Dentist"]);
});

test("push router: mirror urgent sends Signal only urgent and critical alerts; off sends it nothing", async () => {
  const t = router({ mirror: "urgent" });
  await t.r.send("A reply.");
  await t.r.send(`🔐 Needs your OK (code K7FA)\nx`);
  await t.r.send(formatAlert({ id: 2, severity: "notify", title: "rain", detail: "" }), undefined, "alert");
  await t.r.send(urgent, undefined, "alert");
  await t.r.send(critical, undefined, "alert");
  assert.equal(t.pushes.length, 5);
  assert.deepEqual(t.signal, [urgent, critical]);
  t.state.mirror = "off";
  await t.r.send(urgent, undefined, "alert");
  await t.r.send("Another reply.");
  assert.deepEqual(t.signal, [urgent, critical], "off: nothing more on Signal");
  assert.equal(t.pushes.length, 7);
});

test("push router: a push that reaches no device falls back to Signal for that message", async () => {
  for (const o of [{ delivered: 0 }, { pushThrows: true }, { devices: 0 }]) {
    const t = router({ mirror: "off", ...o });
    await t.r.send("The 9:40 is booked.");
    assert.deepEqual(t.signal, ["The 9:40 is booked."], JSON.stringify(o));
  }
  // Delivered: off means off.
  const t = router({ mirror: "off" });
  await t.r.send("The 9:40 is booked.");
  assert.deepEqual(t.signal, []);
});

test("push router: a conversation on Signal stays on Signal, whatever the mirror", async () => {
  const t = router({ mirror: "off" });
  await t.r.start(() => {});
  await t.r.send("📎 report.pdf", ["/tmp/report.pdf"]);
  assert.deepEqual(t.signal, [], "the app has the file");
  t.inbound();
  await t.r.send("Answer to what you wrote on Signal.");
  assert.equal(t.signal.length, 1);
  t.advance(31 * 60_000);
  await t.r.send("Later, on its own.");
  assert.equal(t.signal.length, 1, "half an hour on, the mirror decides again");
});

test("push router: no push while the app is on screen, except urgent and critical alerts", async () => {
  const t = router({ mirror: "off", appOpen: true });
  await t.r.send("A reply you're watching arrive.");
  assert.deepEqual([t.pushes, t.signal], [[], []], "seen in the app: no push, and no fallback either");
  await t.r.send(urgent, undefined, "alert");
  assert.equal(t.pushes.length, 1);
});

test("push router: a Signal failure is a warning when the push went out, an error when nothing did", async () => {
  await router({ signalFails: true }).r.send("fine");
  await assert.rejects(router({ signalFails: true, delivered: 0 }).r.send("lost"), /signal-cli down/);
});

test("push router: with only the app, a message no device got waits in the chat, but an urgent alert is an error", async () => {
  const only = (devices: number) => new PushRouter(undefined, { push: { count: () => devices, send: async () => ({ delivered: 0, failed: devices, pruned: 0 }) }, mirror: () => "all" });
  await only(0).send("Notifications were never turned on.");
  await assert.rejects(only(0).send(urgent, undefined, "alert"), /not delivered to any device/);
  await assert.rejects(only(1).send("The device didn't get it."), /not delivered to any device/);
});
