import type { Alerts } from "../alerts/alerts.js";
import type { Passkeys } from "../bot/passkey.js";
import { handleBot, type BotWeb } from "../bot/web.js";
import type { Config } from "../config.js";
import type { DB } from "../db.js";
import { log } from "../log.js";
import type { Pages } from "../pages.js";
import { Portal } from "../portal.js";
import { OWNER_PATH, PORTAL_PATH, VaultShares } from "../vaultshare.js";
import type { WiredBot } from "./bot.js";

// Puts the second users' portal and their vault shares together. Neither needs the trading bot:
// passkey enrollment and portal sign-in live under /bot/ for the links already sent out, and the
// dashboard there answers 404 without a bot.

export interface PortalWiring {
  cfg: Config;
  db: DB;
  passkeys: Passkeys;
  pages: Pages;
  alerts: Alerts;
  send: (text: string) => Promise<void>;
  record: (text: string) => void;
  status: () => string;
  bot?: WiredBot;
  /** Ask the owner, by code, to approve a new withdrawal address for the bot. */
  requestWithdrawChange: BotWeb["requestWithdrawChange"];
}

export function startPortal(d: PortalWiring): { portal: Portal; shares: VaultShares } {
  const { cfg, db, passkeys, pages } = d;
  const portal = new Portal({
    db,
    passkeys,
    baseUrl: cfg.pages.base_url,
    alert: (a) => d.alerts.raise(a),
    text: d.send,
    guestIps: cfg.portal.guest_ips,
    status: d.status,
    off: d.bot ? [] : ["bot"],
  });
  pages.restrict((req, url) => portal.allowed(req, url));
  const web: BotWeb = { portal, db, bot: d.bot?.bot, signer: d.bot?.signer, passkeys, pages, record: d.record, requestWithdrawChange: d.requestWithdrawChange };
  pages.route("/bot/", (req, res, url) => handleBot(web, req, res, url));
  // Vault shares: encrypted in the owner's browser, decrypted in the recipient's.
  const shares = new VaultShares({
    home: cfg.home,
    pages,
    session: (req) => portal.session(req),
    recipients: () => portal.list().filter((u) => u.revoked_at === null).map((u) => u.name),
    enrolled: (u) => portal.isActive(u) && passkeys.enrolledFor(u) > 0,
    alert: (a) => d.alerts.raise(a),
    tz: cfg.timezone,
  });
  pages.route(OWNER_PATH, (req, res, url) => shares.handle(req, res, url));
  pages.route(PORTAL_PATH, (req, res, url) => shares.handle(req, res, url));
  // The portal's home and its areas; after /portal/vault/, which wins.
  pages.route("/portal/", (req, res, url, headers) => portal.handle(req, res, url, headers));
  const sweep = () => {
    try {
      shares.sweep();
    } catch (e) {
      log.error("vaultshare: sweep failed", { error: String(e) });
    }
  };
  sweep();
  setInterval(sweep, 5 * 60_000).unref();
  return { portal, shares };
}
