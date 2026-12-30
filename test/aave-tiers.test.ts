import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kvSet, openDb } from "../src/db.js";
import { Alerts } from "../src/alerts/alerts.js";
import { seedWallets } from "../src/alerts/wallets.js";
import { aaveTier, DEFAULT_AAVE_TIERS, Markets } from "../src/alerts/markets.js";
import { aaveTierProblem, aaveTiersFor, loadConfig, type AaveAlertConfig } from "../src/config.js";
import { systemPrompt } from "../src/agent/prompt.js";
import type { Chain } from "../src/integrations/chain.js";

const MYSAFE = "0xc3E76aE15cae6cE72bb57717CC0b79e28baa18CA";
const OTHER = "0x661aF5d43877229371662652ACa2f21148395227";
const CFG: AaveAlertConfig = { aave: DEFAULT_AAVE_TIERS, aave_wallets: { "mysafe.eth": { notify: 1.3, urgent: 1.15, critical: 1.1 } } };

function withConfig<T>(toml: string, fn: () => T): T {
  const file = join(mkdtempSync(join(tmpdir(), "aave-cfg-")), "config.toml");
  writeFileSync(file, `[channel]\nkind = "console"\n${toml}`);
  const prev = process.env.MORMO_CONFIG;
  process.env.MORMO_CONFIG = file;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.MORMO_CONFIG;
    else process.env.MORMO_CONFIG = prev;
  }
}

/** A Markets with fake health factors per address, a real Alerts, and every send recorded. */
function rig(aave: AaveAlertConfig) {
  const db = openDb(mkdtempSync(join(tmpdir(), "mormo-")));
  seedWallets(db, [
    { address: MYSAFE, label: "mysafe.eth", kind: "safe" },
    { address: OTHER, label: "mywallet.eth", kind: "eoa" },
  ]);
  const sent: string[] = [];
  const alerts = new Alerts({ db, send: async (t) => void sent.push(t), record: async () => {}, quiet: () => false });
  const hf = new Map<string, number | null>();
  const chain = {
    aaveHealth: async (who: string) => ({ collateral_usd: "100000", debt_usd: "60000", health_factor: hf.get(who) === null ? null : String(hf.get(who) ?? 3) }),
  } as unknown as Chain;
  const make = (c: AaveAlertConfig) => new Markets(chain, alerts, db, undefined, c);
  return { db, sent, alerts, hf, make, markets: make(aave) };
}

const openAlert = (db: ReturnType<typeof openDb>, addr: string) =>
  db.prepare("SELECT severity, status, title FROM alerts WHERE key = ? AND status IN ('open','acked') ORDER BY id DESC LIMIT 1").get(`aave:${addr}`) as
    | { severity: string; status: string; title: string }
    | undefined;

test("aave tiers: per-wallet override, defaults for the rest", () => {
  const mysafe = aaveTiersFor(CFG, { address: MYSAFE, label: "mysafe.eth" });
  const other = aaveTiersFor(CFG, { address: OTHER, label: "mywallet.eth" });
  assert.deepEqual(mysafe, { notify: 1.3, urgent: 1.15, critical: 1.1 });
  assert.deepEqual(other, DEFAULT_AAVE_TIERS);
  assert.equal(aaveTier(1.22, mysafe)?.severity, "notify");
  assert.equal(aaveTier(1.22, other)?.severity, "urgent");
  assert.equal(aaveTier(1.12, mysafe)?.severity, "urgent");
  assert.equal(aaveTier(1.05, mysafe)?.label, "below 1.1");
  assert.equal(aaveTier(1.35, mysafe), undefined);
  // Keyed by address (any case) beats a label key; a partial override takes the rest from the defaults.
  const byAddr = aaveTiersFor({ aave: DEFAULT_AAVE_TIERS, aave_wallets: { "mysafe.eth": { notify: 1.3, urgent: 1.15, critical: 1.1 }, [MYSAFE.toLowerCase()]: { notify: 1.4 } } }, { address: MYSAFE, label: "Mysafe.ETH" });
  assert.deepEqual(byAddr, { notify: 1.4, urgent: 1.3, critical: 1.15 });
});

test("aave tiers: config defaults, per-wallet override, and ordering validation", () => {
  const cfg = withConfig("", () => loadConfig());
  assert.deepEqual(cfg.alerts.aave, { notify: 1.6, urgent: 1.3, critical: 1.15 });
  assert.deepEqual(aaveTiersFor(cfg.alerts, { address: MYSAFE, label: "mysafe.eth" }), cfg.alerts.aave, "no wallet has levels of its own until the config says so");
  const mine = withConfig(`[alerts.aave_wallets."mysafe.eth"]\nnotify = 1.3\nurgent = 1.15\ncritical = 1.1\n`, () => loadConfig());
  assert.deepEqual(aaveTiersFor(mine.alerts, { address: MYSAFE, label: "mysafe.eth" }), { notify: 1.3, urgent: 1.15, critical: 1.1 });
  assert.equal(cfg.alerts.large_eth, 0.5, "the other alert settings keep their defaults");

  const custom = withConfig(`[alerts]\nlarge_eth = 1\n[alerts.aave]\nnotify = 1.8\n[alerts.aave_wallets."0x661aF5d43877229371662652ACa2f21148395227"]\nurgent = 1.4\n`, () => loadConfig());
  assert.equal(custom.alerts.large_eth, 1);
  assert.deepEqual(custom.alerts.aave, { notify: 1.8, urgent: 1.3, critical: 1.15 });
  assert.deepEqual(aaveTiersFor(custom.alerts, { address: OTHER, label: "mywallet.eth" }), { notify: 1.8, urgent: 1.4, critical: 1.15 });

  assert.throws(() => withConfig(`[alerts.aave]\nurgent = 1.7\n`, () => loadConfig()), /alerts\.aave: tiers must be ordered critical < urgent < notify/);
  assert.throws(() => withConfig(`[alerts.aave_wallets."mysafe.eth"]\ncritical = 1.2\nurgent = 1.2\n`, () => loadConfig()), /aave_wallets\."mysafe\.eth": tiers must be ordered/);
  assert.throws(() => withConfig(`[alerts.aave_wallets."mysafe.eth"]\nnotify = 1.2\nurgent = 1.1\ncritical = 1.0\n`, () => loadConfig()), /every tier must be above 1\.0/);
  // A per-wallet override is checked merged with the defaults: notify 1.2 alone is under the default urgent 1.3.
  assert.throws(() => withConfig(`[alerts.aave_wallets."mysafe.eth"]\nnotify = 1.2\n`, () => loadConfig()), /ordered/);
  assert.equal(aaveTierProblem({ notify: 1.3, urgent: 1.15, critical: 1.1 }), undefined);
  assert.match(aaveTierProblem({ notify: 1.3, urgent: 1.15, critical: Number.NaN })!, /above 1\.0/);
});

test("aave tiers: crossings and recovery fire as before, with the wallet's own lines", async () => {
  const { db, sent, hf, markets } = rig(CFG);
  hf.set(MYSAFE, 1.22);
  hf.set(OTHER, 1.22);
  await markets.checkAave();
  assert.equal(sent.length, 2);
  assert.match(sent[0]!, /mysafe\.eth Aave health factor 1\.220 \(below 1\.3\)[\s\S]*· notify[\s\S]*Debt \$60000, collateral \$100000\. Collateral can fall about 18% before liquidation/);
  assert.match(sent[1]!, /mywallet\.eth Aave health factor 1\.220 \(below 1\.3\)[\s\S]*· urgent/);
  await markets.checkAave();
  assert.equal(sent.length, 2, "staying in a tier sends nothing new");
  hf.set(MYSAFE, 1.12);
  await markets.checkAave();
  assert.equal(sent.length, 3);
  assert.match(sent[2]!, /mysafe\.eth Aave health factor 1\.120 \(below 1\.15\)[\s\S]*· urgent[\s\S]*ack/);
  hf.set(MYSAFE, 1.4);
  await markets.checkAave();
  assert.match(sent[3]!, /mysafe\.eth Aave health recovered to 1\.400[\s\S]*Back above 1\.3\./);
  assert.equal(openAlert(db, MYSAFE), undefined, "recovery closes the open alert");
});

test("aave tiers: changing the lines doesn't re-fire the tier the wallet is in", async () => {
  // mysafe.eth at 1.22 under the old built-in lines: an urgent page, repeating until ack.
  const { db, sent, hf, make, alerts } = rig({ aave: DEFAULT_AAVE_TIERS, aave_wallets: {} });
  hf.set(MYSAFE, 1.22);
  hf.set(OTHER, 1.22);
  await make({ aave: DEFAULT_AAVE_TIERS, aave_wallets: {} }).checkAave();
  assert.equal(sent.length, 2);
  assert.equal(openAlert(db, MYSAFE)?.severity, "urgent");

  // The owner's new lines put mysafe.eth in notify: nothing is sent, and the urgent stops repeating.
  const after = make(CFG);
  await after.checkAave();
  await after.checkAave();
  assert.equal(sent.length, 2, "no message for a tier change caused by config");
  const a = openAlert(db, MYSAFE)!;
  assert.equal(a.severity, "notify");
  assert.match(a.title, /below 1\.3/);
  db.prepare("UPDATE alerts SET last_sent_at = ? WHERE key = ?").run(Date.now() - 3600_000, `aave:${MYSAFE}`);
  await alerts.tick();
  assert.equal(sent.length, 2, "the demoted alert no longer repeats");
  assert.equal(openAlert(db, OTHER)?.severity, "urgent", "other wallets keep the defaults and their alert");

  // Same tier under different lines: still nothing sent.
  await make({ aave: DEFAULT_AAVE_TIERS, aave_wallets: { "mysafe.eth": { notify: 1.35, urgent: 1.15, critical: 1.1 } } }).checkAave();
  assert.equal(sent.length, 2);
  // Lines moved below the wallet entirely: the alert closes quietly; it's not a real recovery.
  await make({ aave: DEFAULT_AAVE_TIERS, aave_wallets: { "mysafe.eth": { notify: 1.2, urgent: 1.15, critical: 1.1 } } }).checkAave();
  assert.equal(sent.length, 2);
  assert.equal(openAlert(db, MYSAFE), undefined);
});

test("aave tiers: a wallet already below the new urgent line is raised once", async () => {
  const { db, sent, hf, make } = rig({ aave: DEFAULT_AAVE_TIERS, aave_wallets: {} });
  hf.set(MYSAFE, 1.5);
  hf.set(OTHER, 3);
  await make({ aave: DEFAULT_AAVE_TIERS, aave_wallets: {} }).checkAave();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /· notify/);

  const stricter = make({ aave: DEFAULT_AAVE_TIERS, aave_wallets: { "mysafe.eth": { notify: 1.8, urgent: 1.6, critical: 1.2 } } });
  await stricter.checkAave();
  assert.equal(sent.length, 2);
  assert.match(sent[1]!, /mysafe\.eth Aave health factor 1\.500 \(below 1\.6\)[\s\S]*· urgent/);
  for (let i = 0; i < 3; i++) await stricter.checkAave();
  assert.equal(sent.length, 2, "not again on every check");
  assert.equal(openAlert(db, MYSAFE)?.severity, "urgent");
});

test("aave tiers: state from before configurable lines counts as the built-in lines", async () => {
  const { db, sent, hf, markets } = rig(CFG);
  // What the old code left behind: a tier and no lines.
  kvSet(db, `aave.tier.${MYSAFE.toLowerCase()}`, "urgent");
  hf.set(MYSAFE, 1.22);
  await markets.checkAave();
  assert.equal(sent.length, 0, "the first check after the upgrade doesn't re-fire mysafe.eth");
});

test("aave tiers: the system prompt states the configured lines", () => {
  const p = systemPrompt({ timezone: "America/New_York", alerts: CFG } as never, [], []);
  assert.match(p, /notify below 1\.6, urgent below 1\.3, critical below 1\.15; set per wallet in config for mysafe\.eth: notify below 1\.3, urgent below 1\.15, critical below 1\.1/);
  assert.doesNotMatch(systemPrompt({ timezone: "America/New_York" } as never, [], []), /set per wallet/);
});
