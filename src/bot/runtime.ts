import { randomBytes } from "node:crypto";
import { getAddress, type Address } from "viem";
import { listWallets, seedWallets } from "../alerts/wallets.js";
import { kvGet, kvSet, type DB } from "../db.js";
import type { Pages } from "../pages.js";
import type { TradingPanel } from "../ops.js";
import type { Secrets } from "../secrets.js";
import type { Bot } from "./bot.js";
import type { Passkeys } from "./passkey.js";
import { MASTER_LABEL, type Signer } from "./signer.js";
import { pendingWithdrawChange } from "./web.js";

// What Mormo's tools and main see of the trading bot: setup, the enrollment link, the
// withdrawal-address change, and the dashboard link. The key itself never comes through here.

export const BOT_LABEL = "trading bot";

export interface BotRuntimeDeps {
  db: DB;
  bot: Bot;
  signer: Signer;
  passkeys: Passkeys;
  pages: Pages;
  /** The tailnet pages server's base URL (also the passkeys' origin). */
  baseUrl: string;
  secrets: Secrets;
  /** ENS names the bot must never touch, resolved through the owner's node at setup. */
  neverLink: string[];
  resolve: (name: string) => Promise<Address>;
  /** Text the owner directly (code, not the model), e.g. the enrollment link. */
  text: (msg: string) => Promise<void>;
  now?: () => number;
}

/**
 * Everything the bot must never send to: the owner's watched wallets (but not the bot's own
 * entry) and the never-link names as resolved at setup.
 */
export function forbiddenAddresses(db: DB, self: Address | undefined): Address[] {
  const watched = listWallets(db).map((w) => w.address).filter((a) => a !== self);
  const named = JSON.parse(kvGet(db, "bot.never_link") ?? "[]") as string[];
  return [...watched, ...named.map((a) => getAddress(a))];
}

export class BotRuntime {
  constructor(private d: BotRuntimeDeps) {}

  get bot(): Bot {
    return this.d.bot;
  }

  get signer(): Signer {
    return this.d.signer;
  }

  get passkeys(): Passkeys {
    return this.d.passkeys;
  }

  dashboardLink(): string {
    return this.d.pages.signedLink("/bot/");
  }

  /**
   * Make the wallet (once): the master key in the secret store, a fresh EOA, the fixed
   * withdrawal address, the bot as a watched wallet, and a passkey enrollment link texted to
   * the owner. Returns only public things.
   */
  async setup(withdrawTo: string): Promise<{ address: Address; withdraw_address: Address }> {
    if (this.d.signer.address) throw new Error(`the bot wallet already exists (${this.d.signer.address})`);
    // Resolved now, so the signer can refuse them without a lookup that could fail or be spoofed later.
    const resolved: string[] = [];
    for (const n of this.d.neverLink) resolved.push(await this.d.resolve(n));
    kvSet(this.d.db, "bot.never_link", JSON.stringify(resolved));
    if (!this.d.secrets.has(MASTER_LABEL)) this.d.secrets.set(MASTER_LABEL, randomBytes(32).toString("hex"));
    const address = this.d.signer.create(withdrawTo);
    seedWallets(this.d.db, [{ address, label: BOT_LABEL, kind: "eoa" }]);
    await this.sendEnrollLink();
    return { address, withdraw_address: this.d.signer.withdrawAddress! };
  }

  /** A one-time passkey enrollment link, texted straight to the owner (never returned to the model). */
  async sendEnrollLink(): Promise<void> {
    const url = `${this.d.baseUrl.replace(/\/$/, "")}/bot/enroll/${this.d.passkeys.enrollToken()}`;
    await this.d.text(`🔑 Register a passkey for the trading bot's controls (one-time link, 15 minutes): ${url}`);
  }

  /** The ops page's trading panel: state and numbers only, read from the bot's own snapshot. */
  async panel(): Promise<TradingPanel> {
    const b = this.d.bot;
    const snap = await b.snapshot();
    const s = b.state;
    const equity = (snap.balances as { equity_usd?: number } | undefined)?.equity_usd;
    const run = snap.run as { pnl_usd?: number } | undefined;
    const last = b.trades(1)[0] as { placed_at: number; side: string; reason: string; status: string } | undefined;
    return {
      state: s.status === "running" ? "running" : s.status === "paused" ? "paused" : "stopped",
      equity_usd: equity,
      position: s.position ? `long from $${s.position.entry_price.toFixed(2)}` : "flat",
      pnl_usd: run?.pnl_usd,
      last_trade: last ? { at: last.placed_at, summary: `${last.side} (${last.reason}), ${last.status}` } : undefined,
      loss_limit_headroom_usd:
        s.day_equity !== undefined && equity !== undefined ? Math.round((equity - s.day_equity * (1 - b.limitsInUse.dailyLoss)) * 100) / 100 : undefined,
    };
  }

  /** Apply a withdrawal-address change the owner confirmed with a passkey and then approved. */
  confirmWithdrawChange(id: string): Address {
    const address = pendingWithdrawChange({ db: this.d.db, now: this.d.now }, id);
    if (!address) throw new Error("no passkey-confirmed change with that id (they expire after 30 minutes); start again from the dashboard");
    kvSet(this.d.db, "bot.withdraw_change", "");
    return this.d.signer.setWithdrawAddress(address);
  }
}
