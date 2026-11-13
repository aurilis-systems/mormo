import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { openDb } from "../src/db.js";
import { DashAuth, DashChannel, handleDash, signingString } from "../src/dash.js";
import { MultiChannel } from "../src/channels/multi.js";
import { Alerts } from "../src/alerts/alerts.js";

const device = () => generateKeyPairSync("ec", { namedCurve: "P-256" });
function signed(k: ReturnType<typeof device>, method: string, path: string, body = "", time = Date.now(), nonce = randomBytes(16).toString("hex")) {
  const sig = sign("sha256", Buffer.from(signingString(method, path, String(time), nonce, Buffer.from(body))), { key: k.privateKey, dsaEncoding: "ieee-p1363" });
  return { "x-mormo-time": String(time), "x-mormo-nonce": nonce, "x-mormo-signature": sig.toString("base64") };
}

function setup() {
  const home = mkdtempSync(join(tmpdir(), "dash-"));
  const db = openDb(home);
  const mac = device();
  const keyFile = join(home, "keys");
  writeFileSync(keyFile, `# devices\n${mac.publicKey.export({ format: "der", type: "spki" }).toString("base64")} hen-mbp\n`);
  return { home, db, mac, auth: new DashAuth(db, keyFile) };
}

test("dash auth: signature, freshness, replay, tampering", () => {
  const { auth, mac } = setup();
  assert.ok(auth.enabled);
  const h = signed(mac, "POST", "/dash/chat", '{"text":"hi"}');
  assert.deepEqual(auth.check("POST", "/dash/chat", h, Buffer.from('{"text":"hi"}')), { ok: true, device: "hen-mbp" });
  assert.equal((auth.check("POST", "/dash/chat", h, Buffer.from('{"text":"hi"}')) as { why: string }).why, "replayed nonce");
  const t = signed(mac, "POST", "/dash/chat", '{"text":"hi"}');
  assert.equal((auth.check("POST", "/dash/chat", t, Buffer.from('{"text":"bye"}')) as { why: string }).why, "bad signature", "body is covered");
  const p = signed(mac, "POST", "/dash/chat", "");
  assert.equal((auth.check("POST", "/dash/alerts/ack", p, Buffer.alloc(0)) as { why: string }).why, "bad signature", "path is covered");
  const old = signed(mac, "GET", "/dash/chat", "", Date.now() - 5 * 60_000);
  assert.equal((auth.check("GET", "/dash/chat", old, Buffer.alloc(0)) as { why: string }).why, "clock skew or stale request");
  const other = signed(device(), "GET", "/dash/chat");
  assert.equal((auth.check("GET", "/dash/chat", other, Buffer.alloc(0)) as { why: string }).why, "bad signature", "unregistered device");
  assert.equal((auth.check("GET", "/dash/chat", {}, Buffer.alloc(0)) as { why: string }).why, "missing signature headers");
  assert.ok(!new DashAuth(openDb(mkdtempSync(join(tmpdir(), "d-"))), "/nonexistent").enabled);
});

test("dash API: chat round trip, presence, ack", async () => {
  const { home, db, mac, auth } = setup();
  const ch = new DashChannel(db, home);
  const inbound: string[] = [];
  await ch.start((m) => inbound.push(m.text));
  const sent: string[] = [];
  const alerts = new Alerts({ db, send: async (t) => void sent.push(t), record: async () => {}, quiet: () => false });
  const id = await alerts.raise({ source: "aave", key: "k", severity: "urgent", title: "hf low", detail: "" });
  const recorded: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    void handleDash({ auth, channel: ch, ack: (i) => alerts.ack(i), record: (t) => void recorded.push(t) }, req, res, url, {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const b = body === undefined ? "" : JSON.stringify(body);
    const r = await fetch(base + path, { method, headers: { ...signed(mac, method, path, b), "Content-Type": "application/json" }, body: b || undefined });
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
  };
  try {
    assert.equal((await fetch(`${base}/dash/chat`)).status, 401);
    // Closed window: not available, so a reply goes elsewhere.
    assert.equal(ch.available(), false);
    await assert.rejects(ch.send("nobody's looking"));
    assert.equal((await call("GET", "/dash/chat")).status, 200);
    assert.equal(ch.available(), true);
    assert.equal((await call("POST", "/dash/chat", { text: "  what's on today  " })).status, 200);
    assert.deepEqual(inbound, ["what's on today"]);
    const f = join(home, "0123456789ab-chart.png");
    writeFileSync(f, "PNG");
    await ch.send("here you go", [f]);
    const poll = (await call("GET", "/dash/chat?after=1")).json as { messages: { dir: string; text: string; files: { id: string; name: string }[] }[] };
    assert.deepEqual(poll.messages.map((m) => [m.dir, m.text]), [["out", "here you go"]]);
    assert.equal(poll.messages[0]!.files[0]!.name, "chart.png");
    const r = await fetch(`${base}/dash/file/${poll.messages[0]!.files[0]!.id}`, { headers: signed(mac, "GET", `/dash/file/${poll.messages[0]!.files[0]!.id}`) });
    assert.equal(await r.text(), "PNG");
    assert.equal((await call("POST", "/dash/chat", { text: "" })).status, 400);

    assert.deepEqual((await call("POST", "/dash/alerts/ack", { id })).json, { acked: [id] });
    assert.match(recorded[0]!, /silenced alert #\d+ from pasiphae-dash/);
    assert.equal((db.prepare("SELECT status FROM alerts WHERE id = ?").get(id) as { status: string }).status, "acked");
  } finally {
    server.close();
  }
});

test("multi-channel skips the dash when its window is closed", async () => {
  const { home, db } = setup();
  const dash = new DashChannel(db, home);
  const got: string[] = [];
  const signal = { name: "signal", start: async () => {}, send: async (t: string) => void got.push(t), stop: async () => {} };
  const m = new MultiChannel([signal, dash]);
  let push: ((t: string) => void) | undefined;
  await m.start(() => {});
  dash.poll(0);
  dash.receive("hi from the desk"); // preferred is now the dash
  await m.send("reply while open");
  assert.equal(got.length, 0);
  const closed = new DashChannel(db, home, 0); // window long closed
  const m2 = new MultiChannel([closed, signal]);
  await m2.send("alert");
  assert.deepEqual(got, ["alert"]);
  void push;
});

test("pager receipts: acking anywhere stops the page; acking the page acks the alert", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "pager-")));
  const cancelled: string[] = [];
  const acked = new Set<string>();
  let n = 0;
  const pager = { page: async () => `rcpt${++n}`.padEnd(30, "x"), cancel: async (r: string) => void cancelled.push(r), acknowledged: async (r: string) => acked.has(r) };
  const alerts = new Alerts({ db, send: async () => {}, record: async () => {}, quiet: () => false, pager });
  const a = await alerts.raise({ source: "s", key: "a", severity: "critical", title: "a", detail: "" });
  const b = await alerts.raise({ source: "s", key: "b", severity: "critical", title: "b", detail: "" });
  alerts.ack(a);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(cancelled, ["rcpt1".padEnd(30, "x")]);
  acked.add("rcpt2".padEnd(30, "x"));
  await alerts.tick();
  assert.equal((db.prepare("SELECT status FROM alerts WHERE id = ?").get(b) as { status: string }).status, "acked");
});

test("dash chat carries files in: stored, shown in the transcript, handed to Mormo", async () => {
  const { home, db } = setup();
  const ch = new DashChannel(db, home);
  const got: import("../src/channels/types.js").InboundMessage[] = [];
  await ch.start((m) => got.push(m));
  ch.receive("", [{ name: "../../etc/receipt.pdf", mime: "application/pdf", data: Buffer.from("%PDF-1.4") }, { name: "photo.png", data: Buffer.from("PNG") }]);
  assert.equal(got[0]!.attachments!.length, 2);
  assert.equal(got[0]!.attachments![0]!.filename, "receipt.pdf", "path stripped from the name");
  assert.equal(got[0]!.attachments![1]!.contentType, "image/png");
  assert.equal(readFileSync(got[0]!.attachments![0]!.path, "utf8"), "%PDF-1.4");
  const t = ch.poll(0).messages[0]!;
  assert.deepEqual(t.files.map((f) => f.name), ["receipt.pdf", "photo.png"]);
  assert.equal(ch.file(t.files[1]!.id)!.data.toString(), "PNG");
});

import { Pages } from "../src/pages.js";
test("private file links: served with a safe type, scripts blocked, unknown types download", async () => {
  const home = mkdtempSync(join(tmpdir(), "pf-"));
  const cfg = { home, pages: { listen_host: "127.0.0.1", listen_port: 18000 + Math.floor(Math.random() * 1000), base_url: "http://127.0.0.1" } } as never;
  const pages = new Pages(cfg, () => ({}));
  pages.start();
  await new Promise((r) => setTimeout(r, 100));
  const port = (cfg as { pages: { listen_port: number } }).pages.listen_port;
  try {
    const png = pages.publishFile("logo drafts.png", Buffer.from("PNGDATA"));
    assert.match(png, /^http:\/\/127\.0\.0\.1\/f\/[A-Za-z0-9_-]{22}\/logo_drafts\.png$/);
    const path = new URL(png).pathname;
    const r = await fetch(`http://127.0.0.1:${port}${path}`);
    assert.equal(r.headers.get("content-type"), "image/png");
    assert.match(r.headers.get("content-security-policy")!, /default-src 'none'/);
    assert.equal(await r.text(), "PNGDATA");
    const exe = new URL(pages.publishFile("tool.exe", Buffer.from("MZ"))).pathname;
    const e = await fetch(`http://127.0.0.1:${port}${exe}`);
    assert.equal(e.headers.get("content-type"), "application/octet-stream");
    assert.match(e.headers.get("content-disposition")!, /attachment/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/f/${"x".repeat(22)}/nope.png`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/f/${path.split("/")[2]}/..%2F..%2Fsecrets%2Flink-key`)).status, 404, "no path tricks");
  } finally {
    pages.stop();
  }
});

import { privateAddress, publicFetch } from "../src/net.js";
test("public fetch refuses loopback, private, tailnet and link-local addresses", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "100.64.0.10", "169.254.169.254", "0.0.0.0", "::1", "fd7a:115c:a1e0::1", "fe80::1", "::ffff:127.0.0.1"]) assert.ok(privateAddress(ip), ip);
  for (const ip of ["1.1.1.1", "151.101.1.69", "2606:4700::1111"]) assert.ok(!privateAddress(ip), ip);
  await assert.rejects(publicFetch("https://127.0.0.1/rss"), /public internet/);
  await assert.rejects(publicFetch("http://example.com/rss"), /only https/);
});

test("the last channel the owner wrote on survives a restart", async () => {
  const { home, db } = setup();
  const saved = new Map<string, string>();
  const remember = { get: () => saved.get("last"), set: (n: string) => void saved.set("last", n) };
  const got: string[] = [];
  const signal = { name: "signal", start: async () => {}, send: async (t: string) => void got.push(t), stop: async () => {} };
  const dash = new DashChannel(db, home);
  const before = new MultiChannel([signal, dash], remember);
  await before.start(() => {});
  dash.receive("from the desk");
  assert.equal(saved.get("last"), "dash");
  // A deploy restarts Mormo: a fresh MultiChannel, the dash window still open and polling.
  const dash2 = new DashChannel(db, home);
  const after = new MultiChannel([signal, dash2], remember);
  await after.start(() => {});
  dash2.poll(0);
  await after.send("the diff is ready");
  assert.deepEqual(got, [], "went to the dash, not Signal");
  assert.equal(dash2.poll(0).messages.at(-1)?.text, "the diff is ready");
});
