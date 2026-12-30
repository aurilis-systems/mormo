import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WalletWatcher } from "../src/alerts/wallets.js";
import type { Config } from "../src/config.js";
import { kvGet, kvSet, openDb } from "../src/db.js";
import { Pages } from "../src/pages.js";
import { Vault } from "../src/vault.js";

const home = () => mkdtempSync(join(tmpdir(), "mormo-fixes-"));

test("vault commits made at the same moment don't trip over each other", async () => {
  const dir = home();
  execFileSync("git", ["init", "-q", dir]);
  const v = new Vault({ path: dir, mac_path: "/x", obsidian_vault: "x" });
  for (let round = 0; round < 5; round++) {
    writeFileSync(join(dir, "a.md"), `a${round}`);
    writeFileSync(join(dir, "b.md"), `b${round}`);
    const done = await Promise.all([v.commit("one"), v.commit("two"), v.commit("three")]);
    assert.deepEqual(done, [true, false, false], "the first takes everything; the others find nothing to do");
  }
});

test("wallet watcher: logs briefly behind the head are retried quietly; anything else, or a long lag, is an error", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const db = openDb(home());
  db.prepare("INSERT INTO wallets(address, label, kind, added_at) VALUES('0x0000000000000000000000000000000000000001', 'w', 'eoa', 0)").run();
  kvSet(db, "wallets.last_block", "10");
  let error = "block range extends beyond current head block";
  const chain = { client: { getBlockNumber: async () => 12n, getLogs: async () => { throw new Error(error); } } };
  const w = new WalletWatcher(chain as never, { raise: async () => {} } as never, db, { largeEth: 1, safeQueue: false, safeApi: "" });
  const scan = () => (w as unknown as { scanBlocks(): Promise<void> }).scanBlocks();
  await scan();
  assert.equal(kvGet(db, "wallets.last_block"), "10", "the same blocks are scanned next time");
  t.mock.timers.tick(6 * 60_000);
  await assert.rejects(scan(), /beyond current head/);
  error = "connection refused";
  await assert.rejects(scan(), /connection refused/);
});

test("pages: a request proxied in from off the tailnet is refused on every route", async () => {
  const dir = home();
  const port = await new Promise<number>((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
  const pages = new Pages({ home: dir, pages: { listen_host: "127.0.0.1", listen_port: port, base_url: "https://mormo.example" } } as unknown as Config, () => ({ ok: true, started: 1, mail: ["secret"] }), undefined, new Map());
  pages.route("/changes", async (_q, res) => void res.writeHead(200).end("diff"));
  pages.start();
  await new Promise((r) => setTimeout(r, 50));
  const get = async (path: string, headers: Record<string, string> = {}) => (await fetch(`http://127.0.0.1:${port}${path}`, { headers })).status;
  try {
    for (const path of ["/changes", "/status", "/healthz"]) {
      assert.equal(await get(path), 200, path);
      assert.equal(await get(path, { "x-forwarded-for": "100.64.0.9" }), 200, "the host's proxy, for a tailnet device");
      assert.equal(await get(path, { "x-forwarded-for": "203.0.113.7" }), 403, path);
      assert.equal(await get(path, { "x-forwarded-for": "100.64.0.9", "cf-ray": "x" }), 403, path);
    }
  } finally {
    (pages as unknown as { server: { close(): void } }).server.close();
  }
});
