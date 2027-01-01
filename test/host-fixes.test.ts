import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WalletWatcher } from "../src/alerts/wallets.js";
import { loadConfig, type Config } from "../src/config.js";
import { kvGet, kvSet, openDb } from "../src/db.js";
import { forwardedFromOutside, Pages, privatePeer, servePrivate } from "../src/pages.js";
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

test("pages: another private network can be used instead, and only a private one", async () => {
  const dir = home();
  const cfg = (networks: string) => {
    writeFileSync(join(dir, "config.toml"), `timezone = "UTC"\n[channel]\nkind = "console"\n[pages]\n${networks}`);
    const was = process.env.MORMO_HOME;
    process.env.MORMO_HOME = dir;
    try {
      return loadConfig().pages.networks;
    } finally {
      if (was === undefined) delete process.env.MORMO_HOME;
      else process.env.MORMO_HOME = was;
    }
  };
  for (const open of ["0.0.0.0/0", "192.0.0.0/8", "203.0.113.0/24", "::/0", "192.168.1.5", "192.168.1.0/33"]) assert.throws(() => cfg(`networks = ["${open}"]`), /private network/, open);
  assert.throws(() => cfg("networks = []"));
  try {
    servePrivate(cfg('networks = ["192.168.1.0/24", "fd00:1::/32"]'));
    for (const ip of ["192.168.1.20", "::ffff:192.168.1.20", "fd00:1::9", "127.0.0.1", "::1"]) assert.ok(privatePeer(ip), ip);
    for (const ip of ["192.168.2.20", "100.64.0.9", "203.0.113.7", "fd7a:115c:a1e0::1", "nonsense", ""]) assert.ok(!privatePeer(ip), ip);
    // Through a proxy on this machine, it's who the proxy saw that counts.
    const from = (ip: string) => forwardedFromOutside({ headers: { "x-forwarded-for": ip } });
    assert.deepEqual([from("192.168.1.20"), from("203.0.113.7"), from("203.0.113.7, 192.168.1.20")], [false, true, true]);
  } finally {
    servePrivate(cfg(""));
  }
  assert.ok(privatePeer("100.64.0.9") && !privatePeer("192.168.1.20"), "Tailscale's addresses unless set");
});

test("health checks ask for Mormo where its config says it listens", () => {
  const dir = home();
  // Not on a tailnet, even when the machine running this is: with no address in the config, its own would be used.
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "tailscale"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(dir, "bin", "tailscale"), 0o755);
  const at = (config: string) => {
    writeFileSync(join(dir, "config.toml"), config);
    return execFileSync("bash", ["deploy/snapshot.sh", "address"], { encoding: "utf8", env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, MORMO_HOME: dir } }).trim();
  };
  assert.equal(at('[relay]\nlisten_host = "10.9.9.9"\n[pages]\nlisten_host = "192.168.1.10"   # the LAN\nlisten_port = 9000\n[portal]\nx = 1\n[apod]\nlisten_port = 1\n'), "http://192.168.1.10:9000");
  assert.equal(at('[pages]\nlisten_host = "fd00:1::2"\n'), "http://[fd00:1::2]:8787");
  assert.equal(at('timezone = "UTC"\n'), "http://127.0.0.1:8787");
});

const noSha = spawnSync("sh", ["-c", "command -v sha256sum"]).status !== 0;
test("snapshots: after 14 days what's private goes, and the newest five keep a release to go back to", { skip: noSha && "needs sha256sum" }, () => {
  const dir = home();
  const store = join(dir, "store");
  for (const d of ["bin", "home", "store"]) mkdirSync(join(dir, d));
  for (const c of ["flock", "systemctl"]) {
    writeFileSync(join(dir, "bin", c), `#!/bin/sh\necho ${c} >>"${dir}/ran"\n`);
    chmodSync(join(dir, "bin", c), 0o755);
  }
  const snap = (daysAgo: number, tag: string, whole = true) => {
    const name = `${new Date(Date.now() - daysAgo * 86400_000).toISOString().replace(/[-:]|\.\d+/g, "")}-${tag}`;
    mkdirSync(join(store, name));
    for (const f of ["mormo.db.zst", "files.tar.zst", "etc.tar.zst", "release.tar.zst", "revision"]) writeFileSync(join(store, name, f), `${f} ${tag}`);
    execFileSync("sh", ["-c", "sha256sum ./*.zst revision >SHA256SUMS"], { cwd: join(store, name) });
    if (whole) writeFileSync(join(store, name, "ok"), "");
    return name;
  };
  const fresh = [snap(1, "a"), snap(13.9, "b")];
  const cutOff = [snap(2, "killed", false), snap(20, "killed", false)];
  const kept = [snap(14.1, "c"), snap(30, "d"), snap(31, "e")];
  const old = [snap(32, "f"), snap(400, "g")];
  mkdirSync(join(store, "by-hand"));
  for (const [d, days] of [[".snapshot-old", 20], [".snapshot-now", 0], ["vault", 20]] as const) {
    mkdirSync(join(dir, "home", d));
    utimesSync(join(dir, "home", d), new Date(), new Date(Date.now() - days * 86400_000));
  }
  const run = (...a: string[]) => spawnSync("bash", ["deploy/snapshot.sh", ...a], { encoding: "utf8", env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, MORMO_SNAPSHOTS: store, MORMO_HOME: join(dir, "home") } });
  const all = () => readdirSync(store, { recursive: true }).filter((f) => f !== ".lock").sort();

  const before = all();
  assert.match(run("prune", "--dry-run").stdout, /^dry run: 4 deleted, 3 cut down/);
  assert.deepEqual(all(), before, "a dry run deletes nothing");

  const r = run("prune");
  assert.equal(r.status, 0, r.stderr);
  for (const n of [...fresh, cutOff[0]!]) assert.ok(existsSync(join(store, n, "mormo.db.zst")), `${n} is whole`);
  for (const n of kept) assert.deepEqual(readdirSync(join(store, n)).sort(), ["SHA256SUMS", "ok", "release.tar.zst", "revision"]);
  for (const n of [cutOff[1]!, ...old]) assert.ok(!existsSync(join(store, n)), `${n} is gone`);
  assert.ok(existsSync(join(store, "by-hand")), "a folder it didn't make");
  assert.deepEqual(readdirSync(join(dir, "home")).sort(), [".snapshot-now", "vault"]);
  const after = all();
  assert.match(run("prune").stdout, /^0 deleted, 0 cut down/);
  assert.deepEqual(all(), after);

  // Cut down, it still passes its checksums, and putting its database back stops before Mormo does.
  const back = run("restore-db", kept[0]!);
  assert.match(back.stderr, /its database is gone; nothing was changed/);
  assert.ok(!execFileSync("cat", [join(dir, "ran")], { encoding: "utf8" }).includes("systemctl"));
  assert.match(run("list").stdout, new RegExp(`${kept[0]}.*app code only`));
});
