import { z } from "zod";
import { getAddress, isAddress } from "viem";
import { defineTool, untrusted, type ToolCtx, type ToolDef } from "./types.js";
import { listWallets } from "../alerts/wallets.js";
import { formatLocal } from "../time.js";
import { kvSet } from "../db.js";

function alertsOf(ctx: ToolCtx) {
  if (!ctx.alerts) throw new Error("alerts aren't set up");
  return ctx.alerts;
}

const alertsRecent = defineTool({
  readsPrivateData: true,
  name: "alerts_recent",
  description:
    "Alerts Mormo raised recently (wallet activity, security, downtime), with severity and whether the owner acknowledged them. Use for briefs, 'anything happen?' and follow-ups on an alert.",
  input: z.object({
    hours: z.number().positive().max(24 * 30).default(24),
    min_severity: z.enum(["info", "notify", "urgent", "critical"]).default("notify"),
  }),
  async run(i, ctx) {
    return untrusted(
      "alerts",
      alertsOf(ctx)
        .recent(i.hours, i.min_severity)
        .map((a) => ({ id: a.id, severity: a.severity, status: a.status, title: a.title, detail: a.detail, link: a.link, at: formatLocal(a.created_at, ctx.cfg.timezone) })),
    );
  },
});

const alertAck = defineTool({
  name: "alert_ack",
  description: "Acknowledge an alert (stops its repeats), or all open urgent/critical alerts if no id. Only when the owner says so.",
  input: z.object({ id: z.number().int().optional() }),
  async run(i, ctx) {
    return { acked: alertsOf(ctx).ack(i.id) };
  },
});

const walletList = defineTool({
  readsPrivateData: true,
  name: "wallet_list",
  description: "Wallets Mormo watches for alerts (Safes and plain accounts).",
  input: z.object({}),
  async run(_i, ctx) {
    return listWallets(ctx.db);
  },
});

const walletAdd = defineTool({
  name: "wallet_add",
  description:
    "Start watching a wallet for alerts: kind 'safe' (multisig: owner/threshold/module changes, proposals, executions) or 'eoa' (outgoing transactions, approvals, transfers). Accepts an address or ENS name; ENS is resolved once now. If unsure whether it's a Safe, omit kind and Mormo checks.",
  input: z.object({ who: z.string(), label: z.string().min(1).max(40), kind: z.enum(["safe", "eoa"]).optional() }),
  async run(i, ctx) {
    if (!ctx.chain) throw new Error("no Ethereum node configured");
    const { address } = await ctx.chain.resolve(i.who);
    let kind = i.kind;
    if (!kind) {
      const isSafe = await ctx.chain.client
        .readContract({ address, abi: [{ type: "function", name: "getThreshold", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }], functionName: "getThreshold" })
        .then(() => true)
        .catch(() => false);
      kind = isSafe ? "safe" : "eoa";
    }
    ctx.db
      .prepare("INSERT INTO wallets(address, label, kind, added_at, active) VALUES(?, ?, ?, ?, 1) ON CONFLICT(address) DO UPDATE SET label = excluded.label, kind = excluded.kind, active = 1")
      .run(address, i.label, kind, ctx.now());
    return { watching: address, label: i.label, kind, note: "Alerts start from the next block; the first configuration check sets a baseline." };
  },
});

const walletRemove = defineTool({
  name: "wallet_remove",
  description: "Stop watching a wallet. Needs the owner's approval: silently dropping a wallet from monitoring is what an attacker would want.",
  input: z.object({ who: z.string() }),
  confirm: (i, ctx) => {
    const w = listWallets(ctx.db).find((x) => x.label.toLowerCase() === i.who.toLowerCase() || x.address.toLowerCase() === i.who.toLowerCase());
    if (!w) throw new Error(`not watching ${i.who}`);
    return `Stop watching ${w.label} (${w.address}). No more alerts for it, including owner or threshold changes.`;
  },
  async run(i, ctx) {
    const r = ctx.db.prepare("UPDATE wallets SET active = 0 WHERE lower(label) = lower(?) OR lower(address) = lower(?)").run(i.who, i.who);
    if (!r.changes) throw new Error(`not watching ${i.who}`);
    return { removed: i.who };
  },
});

const walletExpect = defineTool({
  name: "wallet_expect",
  description:
    "The owner says they're about to transact from a wallet ('I'm executing a Safe tx', 'about to swap from mywallet.eth'). For the given minutes, that wallet's executions, sends and approvals alert at notify instead of urgent. Owner/threshold/module changes and unknown delegatecalls stay critical regardless.",
  input: z.object({ who: z.string(), minutes: z.number().int().min(5).max(24 * 60).default(60) }),
  async run(i, ctx) {
    const w = listWallets(ctx.db).find((x) => x.label.toLowerCase() === i.who.toLowerCase() || x.address.toLowerCase() === i.who.toLowerCase());
    const address = w?.address ?? (isAddress(i.who) ? getAddress(i.who) : undefined);
    if (!address) throw new Error(`not watching ${i.who}`);
    const until = ctx.now() + i.minutes * 60_000;
    kvSet(ctx.db, `wallets.expect.${address.toLowerCase()}`, String(until));
    return { wallet: w?.label ?? address, expecting_until: formatLocal(until, ctx.cfg.timezone) };
  },
});

export const ALERT_TOOLS: ToolDef[] = [alertsRecent, alertAck, walletList, walletAdd, walletRemove, walletExpect] as ToolDef[];
