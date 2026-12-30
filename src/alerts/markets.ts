import { formatUnits, getAddress, parseAbi, type Address } from "viem";
import type { Chain } from "../integrations/chain.js";
import { aaveTiersFor, type AaveAlertConfig, type AaveTiers } from "../config.js";
import { kvGet, kvSet, type DB } from "../db.js";
import type { Alerts, Severity } from "./alerts.js";
import { listWallets } from "./wallets.js";

// Market and position alerts, all read from the host's own Erigon (so nothing
// learns what the owner holds or watches):
// - prices sampled every minute from Chainlink feeds and Aave's oracle
// - moves over 1h / 24h, and stablecoin depegs
// - Aave health factor tiers for every watched wallet with debt (lines from config, per wallet)

export const MARKET_SCHEMA = `
CREATE TABLE IF NOT EXISTS price_samples (
  asset TEXT NOT NULL,
  at INTEGER NOT NULL,
  usd REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS price_samples_asset ON price_samples(asset, at);
`;

const FEED = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function decimals() view returns (uint8)",
]);
const AAVE_ORACLE: Address = "0x54586bE62E3c3580375aE3723C145253060Ca0C2";
const ORACLE = parseAbi(["function getAssetPrice(address asset) view returns (uint256)"]);

export interface AssetDef {
  symbol: string;
  source: "chainlink" | "aave";
  address: Address;
  /** Pegged to $1: alert on depeg instead of on moves. */
  stable?: boolean;
}

export const DEFAULT_ASSETS: AssetDef[] = [
  { symbol: "ETH", source: "chainlink", address: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419" },
  { symbol: "BTC", source: "chainlink", address: "0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c" },
  { symbol: "wstETH", source: "aave", address: "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0" },
  { symbol: "cbETH", source: "aave", address: "0xBe9895146f7AF43049ca1c1AE358B0541Ea49704" },
  { symbol: "cbBTC", source: "aave", address: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf" },
  { symbol: "USDC", source: "aave", address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", stable: true },
];

/** Move thresholds in %: [notify, urgent]. */
const MOVE_RULES: { window: "1h" | "24h"; ms: number; notify: number; urgent: number }[] = [
  { window: "1h", ms: 3600_000, notify: 7, urgent: 12 },
  { window: "24h", ms: 86400_000, notify: 12, urgent: 20 },
];

/** The built-in Aave tiers, used where config doesn't say otherwise. */
export const DEFAULT_AAVE_TIERS: AaveTiers = { notify: 1.6, urgent: 1.3, critical: 1.15 };

/** Aave health factor tiers. */
export function aaveTier(hf: number | null, t: AaveTiers = DEFAULT_AAVE_TIERS): { severity: Severity; label: string } | undefined {
  if (hf === null) return undefined;
  if (hf < t.critical) return { severity: "critical", label: `below ${t.critical}` };
  if (hf < t.urgent) return { severity: "urgent", label: `below ${t.urgent}` };
  if (hf < t.notify) return { severity: "notify", label: `below ${t.notify}` };
  return undefined;
}

const TIER_RANK: Record<string, number> = { "": 0, notify: 1, urgent: 2, critical: 3 };
const linesOf = (t: AaveTiers) => `${t.notify}/${t.urgent}/${t.critical}`;

/** How far collateral prices can fall (uniformly, debt in stables) before HF hits 1. */
export function liquidationDistance(hf: number): number {
  return hf > 1 ? (1 - 1 / hf) * 100 : 0;
}

export function pctChange(from: number, to: number): number {
  return ((to - from) / from) * 100;
}

export class Markets {
  private lastSample = 0;
  private lastAave = 0;
  private decimals = new Map<string, number>();

  constructor(
    private chain: Chain,
    private alerts: Alerts,
    private db: DB,
    private assets: AssetDef[] = DEFAULT_ASSETS,
    private aave: AaveAlertConfig = { aave: DEFAULT_AAVE_TIERS, aave_wallets: {} },
  ) {}

  async price(a: AssetDef): Promise<number> {
    const c = this.chain.client;
    if (a.source === "aave") return Number(formatUnits(await c.readContract({ address: AAVE_ORACLE, abi: ORACLE, functionName: "getAssetPrice", args: [a.address] }), 8));
    let d = this.decimals.get(a.address);
    if (d === undefined) {
      d = Number(await c.readContract({ address: a.address, abi: FEED, functionName: "decimals" }));
      this.decimals.set(a.address, d);
    }
    const [, answer] = await c.readContract({ address: a.address, abi: FEED, functionName: "latestRoundData" });
    return Number(formatUnits(answer, d));
  }

  /** Current USD price by symbol (case-insensitive), for price watches and questions. */
  async priceOf(symbol: string): Promise<number> {
    const a = this.assets.find((x) => x.symbol.toLowerCase() === symbol.toLowerCase());
    if (!a) throw new Error(`no price source for ${symbol}; known: ${this.assets.map((x) => x.symbol).join(", ")}`);
    return this.price(a);
  }

  get symbols(): string[] {
    return this.assets.map((a) => a.symbol);
  }

  private sampleAt(asset: string, at: number): number | undefined {
    // Nearest sample within 10 minutes of the target time.
    const r = this.db
      .prepare("SELECT usd FROM price_samples WHERE asset = ? AND at BETWEEN ? AND ? ORDER BY ABS(at - ?) LIMIT 1")
      .get(asset, at - 600_000, at + 600_000, at) as { usd: number } | undefined;
    return r?.usd;
  }

  /** Called every scheduler tick; samples once a minute and checks the rules. */
  async poll(): Promise<void> {
    const now = Date.now();
    if (now - this.lastSample >= 60_000) {
      this.lastSample = now;
      await this.samplePrices(now);
    }
    if (now - this.lastAave >= 2 * 60_000) {
      this.lastAave = now;
      await this.checkAave();
    }
  }

  private async samplePrices(now: number): Promise<void> {
    const ins = this.db.prepare("INSERT INTO price_samples(asset, at, usd) VALUES(?, ?, ?)");
    for (const a of this.assets) {
      let usd: number;
      try {
        usd = await this.price(a);
      } catch {
        continue;
      }
      ins.run(a.symbol, now, usd);
      if (a.stable) {
        const dev = Math.abs(usd - 1);
        const sev: Severity | undefined = dev >= 0.05 ? "critical" : dev >= 0.015 ? "urgent" : undefined;
        if (sev)
          await this.alerts.raise({
            source: "markets",
            key: `depeg:${a.symbol}:${Math.floor(now / 21_600_000)}`,
            severity: sev,
            title: `${a.symbol} is off its peg: $${usd.toFixed(4)}`,
            detail: `Read from ${a.source === "aave" ? "Aave's oracle" : "Chainlink"} on your node. Check any positions that rely on it.`,
          });
        continue;
      }
      for (const r of MOVE_RULES) {
        const then = this.sampleAt(a.symbol, now - r.ms);
        if (!then) continue;
        const pct = pctChange(then, usd);
        const abs = Math.abs(pct);
        if (abs < r.notify) continue;
        const sev: Severity = abs >= r.urgent ? "urgent" : "notify";
        const dir = pct > 0 ? "up" : "down";
        await this.alerts.raise({
          source: "markets",
          // One alert per asset/window/direction per 6 hours; escalates if the move deepens.
          key: `move:${a.symbol}:${r.window}:${dir}:${Math.floor(now / 21_600_000)}`,
          severity: sev,
          title: `${a.symbol} ${dir} ${abs.toFixed(1)}% in ${r.window}: $${usd.toLocaleString("en-US", { maximumFractionDigits: 2 })}`,
          detail: `From $${then.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${r.window} ago.${dir === "down" ? " Aave positions are checked separately." : ""}`,
        });
      }
    }
  }

  /** Called from poll() every two minutes. */
  async checkAave(): Promise<void> {
    for (const w of listWallets(this.db)) {
      let h;
      try {
        h = await this.chain.aaveHealth(w.address);
      } catch {
        continue;
      }
      const hf = h.health_factor === null ? null : Number(h.health_factor);
      const t = aaveTiersFor(this.aave, w);
      const tier = aaveTier(hf, t);
      const addr = getAddress(w.address).toLowerCase();
      const stateKey = `aave.tier.${addr}`;
      const linesKey = `aave.lines.${addr}`;
      const prev = kvGet(this.db, stateKey) ?? "";
      // State saved before the lines were configurable was judged against the built-in ones.
      const moved = (kvGet(this.db, linesKey) ?? linesOf(DEFAULT_AAVE_TIERS)) !== linesOf(t);
      kvSet(this.db, stateKey, tier?.severity ?? "");
      kvSet(this.db, linesKey, linesOf(t));
      const link = `https://app.aave.com/?marketName=proto_mainnet_v3`;
      const alert =
        tier && hf !== null
          ? {
              source: "aave",
              key: `aave:${w.address}`,
              severity: tier.severity,
              title: `${w.label} Aave health factor ${hf.toFixed(3)} (${tier.label})`,
              detail: `Debt $${Number(h.debt_usd).toFixed(0)}, collateral $${Number(h.collateral_usd).toFixed(0)}. Collateral can fall about ${liquidationDistance(hf).toFixed(0)}% before liquidation (assuming stablecoin debt). Repay or add collateral to raise it.`, action: `Repay or add collateral to raise it.`,
              link,
            }
          : undefined;
      if (moved && TIER_RANK[tier?.severity ?? ""]! <= (TIER_RANK[prev] ?? 0)) {
        // The lines moved, not the health factor: nothing was crossed, so nothing is sent. The
        // open alert takes the new tier (an urgent that's now a notify stops repeating), or closes
        // if the wallet is above every line now. A tier above the old one falls through to
        // raise(), once: on the next check the lines haven't moved and the open alert dedupes it.
        if (alert) this.alerts.settle(alert);
        else if (prev) this.alerts.resolve(`aave:${w.address}`);
        continue;
      }
      if (alert) {
        await this.alerts.raise(alert);
      } else if (prev && !tier) {
        // Recovered above every tier: say so once, and close the open alert so it stops repeating.
        this.alerts.resolve(`aave:${w.address}`);
        await this.alerts.raise({
          source: "aave",
          key: `aave-ok:${w.address}:${Math.floor(Date.now() / 3600_000)}`,
          severity: "notify",
          title: `${w.label} Aave health recovered to ${hf === null ? "no debt" : hf.toFixed(3)}`,
          detail: `Back above ${t.notify}.`,
          link,
        });
      }
    }
  }
}
