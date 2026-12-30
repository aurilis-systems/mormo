import { erc20Abi } from "viem";
import { Bot, DEFAULT_LIMITS } from "../bot/bot.js";
import { LiveIO } from "../bot/live.js";
import type { Passkeys } from "../bot/passkey.js";
import { BotRuntime, forbiddenAddresses } from "../bot/runtime.js";
import { MASTER_LABEL, Signer } from "../bot/signer.js";
import { emaRsi } from "../bot/strategy.js";
import type { Config } from "../config.js";
import { kvGet, type DB } from "../db.js";
import type { Chain } from "../integrations/chain.js";
import { log } from "../log.js";
import type { TradingPanel } from "../ops.js";
import type { Pages } from "../pages.js";
import type { Secrets } from "../secrets.js";

// Puts the self-custody trading bot together. Off unless [bot] enabled = true, and it needs the
// owner's node. Its key is decrypted only inside the Signer; everything here sees addresses and
// numbers.

/**
 * Whether this install runs the bot. A wallet that already exists keeps it on whatever the config
 * says: its dashboard is the only way to withdraw from it.
 */
export function botWanted(cfg: Pick<Config, "bot">, db: DB): boolean {
  return cfg.bot.enabled || kvGet(db, "bot.address") !== undefined;
}

export interface BotDeps {
  cfg: Config;
  db: DB;
  chain: Chain;
  secrets: Secrets;
  passkeys: Passkeys;
  pages: Pages;
  /** Text the owner. */
  send: (text: string) => Promise<void>;
  /** Tell the conversation. */
  record: (text: string) => void;
}

export interface WiredBot {
  runtime: BotRuntime;
  bot: Bot;
  signer: Signer;
  /** The ops page's panel, refreshed with each tick so a page load never waits on the node. */
  panel: () => TradingPanel | undefined;
}

export function startBot(d: BotDeps): WiredBot {
  const { cfg, db } = d;
  const client = d.chain.client;
  const signer: Signer = new Signer({
    db,
    masterKey: () => d.secrets.get(MASTER_LABEL),
    balanceOf: (token, owner) => client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [owner] }),
    ethUsd: () => io.ethUsd(),
    forbidden: () => forbiddenAddresses(db, signer.address),
    maxGasGwei: () => cfg.bot.max_gas_gwei,
  });
  const io = new LiveIO(client, signer, () => cfg.bot.max_gas_gwei);
  const limits = {
    ...DEFAULT_LIMITS,
    dailyLoss: cfg.bot.daily_loss,
    maxTradesPerDay: cfg.bot.max_trades_per_day,
    maxGasGwei: cfg.bot.max_gas_gwei,
    gasReserveEth: cfg.bot.gas_reserve_eth,
    runHours: cfg.bot.run_hours,
  };
  const tell = (text: string) => {
    void d.send(text);
    d.record(text);
  };
  const bot = new Bot(db, io, emaRsi, limits, tell, cfg.timezone);
  const runtime = new BotRuntime({
    db,
    bot,
    signer,
    passkeys: d.passkeys,
    pages: d.pages,
    baseUrl: cfg.pages.base_url,
    secrets: d.secrets,
    neverLink: cfg.bot.never_link,
    resolve: async (n) => (await d.chain.resolve(n)).address,
    text: d.send,
  });
  let panel: TradingPanel | undefined;
  const refresh = () =>
    runtime
      .panel()
      .then((v) => void (panel = v))
      .catch((e) => log.warn("bot: ops panel failed", { error: String(e) }));
  void refresh();
  setInterval(() => void bot.tick().finally(refresh), 60_000).unref();
  return { runtime, bot, signer, panel: () => panel };
}
