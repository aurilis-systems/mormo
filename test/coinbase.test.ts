import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Coinbase, cdpJwt } from "../src/integrations/coinbase.js";

const ADDR_A = "0x1111111111111111111111111111111111111111";
const ADDR_B = "0x2222222222222222222222222222222222222222";

test("coinbase: JWT is ES256 over method+host+path, two-minute lifetime", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwt = cdpJwt({ kid: "organizations/o/apiKeys/k", key: privateKey, alg: "ES256" }, "GET", "/v2/accounts?limit=300", 1_000_000);
  const [h, p, s] = jwt.split(".");
  const header = JSON.parse(Buffer.from(h!, "base64url").toString());
  const payload = JSON.parse(Buffer.from(p!, "base64url").toString());
  assert.equal(header.alg, "ES256");
  assert.equal(header.kid, "organizations/o/apiKeys/k");
  assert.match(header.nonce, /^[0-9a-f]{32}$/);
  assert.deepEqual(payload, { iss: "cdp", sub: "organizations/o/apiKeys/k", nbf: 1_000_000, exp: 1_000_120, uri: "GET api.coinbase.com/v2/accounts" });
  assert.ok(verify("sha256", Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s!, "base64url")));
});

test("coinbase: deposit address is pinned; a changed one is refused", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "cb-")));
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const key = JSON.stringify({ name: "organizations/o/apiKeys/k", privateKey: privateKey.export({ type: "sec1", format: "pem" }) });
  let current = ADDR_A;
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const u = String(url);
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (u.includes("acct-staked")) return new Response(JSON.stringify({ errors: [{ message: "wrong account" }] }), { status: 400 });
    if (u.includes("/addresses")) return json({ data: [{ address: current, network: "ethereum", created_at: "2026-01-01" }, { address: "bc1qnotevm", network: "bitcoin" }] });
    if (u.includes("/v2/accounts")) return json({ data: [{ id: "acct-staked", name: "Staked ETH", type: "wallet", currency: { code: "ETH" }, balance: { amount: "0", currency: "ETH" } }, { id: "acct-eth", name: "ETH Wallet", type: "wallet", currency: { code: "ETH" }, balance: { amount: "2.5", currency: "ETH" } }, { id: "acct-usd", name: "Cash", type: "fiat", currency: { code: "USD" }, balance: { amount: "100", currency: "USD" } }], pagination: { next_uri: null } });
    if (u.includes("/prices/ETH-USD")) return json({ data: { amount: "3000" } });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  try {
    const c = new Coinbase(db, () => key);
    const first = await c.depositAddress("eth");
    assert.deepEqual(first, { address: ADDR_A, firstUse: true });
    c.pin("ETH", first.address);
    assert.deepEqual(await c.depositAddress("ETH"), { address: ADDR_A, firstUse: false });
    current = ADDR_B;
    await assert.rejects(c.depositAddress("ETH"), /different ETH deposit address/);
    const b = await c.balances();
    assert.deepEqual(b.map((r) => [r.currency, r.usd]), [["ETH", 7500], ["USD", 100]]);
  } finally {
    globalThis.fetch = real;
  }
});
