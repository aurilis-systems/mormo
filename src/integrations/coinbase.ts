import { createPrivateKey, randomBytes, sign, type KeyObject } from "node:crypto";
import { getAddress, isAddress, type Address } from "viem";
import { kvGet, kvSet, type DB } from "../db.js";

// The owner's Coinbase account, read-only: balances, and deposit addresses so Safe proposals
// can say "to Coinbase". The key is a Coinbase Developer Platform secret key with View
// permission only (no Trade, no Transfer), so nothing here can move money out of Coinbase.
//
// Every request carries a fresh ES256 (or Ed25519) JWT bound to its method and path, valid
// for two minutes, as the CDP key scheme requires.
//
// Deposit addresses are pinned: the first one used for an asset is remembered, and if
// Coinbase's API ever returns a different one, proposals to "coinbase" stop until the owner
// confirms the new address. A compromised or confused response can't quietly redirect funds.

const HOST = "api.coinbase.com";

interface KeyFile {
  name?: string;
  id?: string;
  privateKey: string;
}

function b64url(b: Buffer | string): string {
  return Buffer.from(b).toString("base64url");
}

/** The signing key from the CDP JSON file: a PEM EC key (ES256) or a base64 Ed25519 key (EdDSA). */
function loadKey(k: KeyFile): { kid: string; key: KeyObject; alg: "ES256" | "EdDSA" } {
  const kid = k.name ?? k.id;
  if (!kid) throw new Error("Coinbase key file has no name/id");
  if (k.privateKey.includes("BEGIN")) return { kid, key: createPrivateKey(k.privateKey), alg: "ES256" };
  const raw = Buffer.from(k.privateKey, "base64");
  if (raw.length !== 64 && raw.length !== 32) throw new Error("Coinbase key isn't a PEM EC key or a base64 Ed25519 key");
  // PKCS#8 wrapper for a raw 32-byte Ed25519 seed.
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), raw.subarray(0, 32)]);
  return { kid, key: createPrivateKey({ key: der, format: "der", type: "pkcs8" }), alg: "EdDSA" };
}

export function cdpJwt(k: { kid: string; key: KeyObject; alg: "ES256" | "EdDSA" }, method: string, path: string, now = Math.floor(Date.now() / 1000)): string {
  const header = { alg: k.alg, typ: "JWT", kid: k.kid, nonce: randomBytes(16).toString("hex") };
  const payload = { iss: "cdp", sub: k.kid, nbf: now, exp: now + 120, uri: `${method} ${HOST}${path.split("?")[0]}` };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = k.alg === "ES256" ? sign("sha256", Buffer.from(input), { key: k.key, dsaEncoding: "ieee-p1363" }) : sign(null, Buffer.from(input), k.key);
  return `${input}.${b64url(sig)}`;
}

interface V2Account {
  id: string;
  name: string;
  type: string;
  currency: { code: string; name?: string } | string;
  balance: { amount: string; currency: string };
}

const code = (a: V2Account) => (typeof a.currency === "string" ? a.currency : a.currency.code).toUpperCase();

export class Coinbase {
  constructor(
    private db: DB,
    private keyJson: () => string | undefined,
  ) {}

  get configured(): boolean {
    return !!this.keyJson();
  }

  private async get<T>(path: string): Promise<T> {
    const raw = this.keyJson();
    if (!raw) throw new Error("Coinbase isn't connected (secrets/coinbase-key.json)");
    const k = loadKey(JSON.parse(raw) as KeyFile);
    const res = await fetch(`https://${HOST}${path}`, {
      headers: { Authorization: `Bearer ${cdpJwt(k, "GET", path)}`, Accept: "application/json", "CB-VERSION": "2024-01-01" },
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json().catch(() => ({}))) as T & { errors?: { id?: string; message?: string }[]; message?: string };
    if (!res.ok) throw new Error(`Coinbase ${res.status}: ${body.errors?.[0]?.message ?? body.message ?? "request failed"}${res.status === 401 ? " (check the key, and that it's allowed from this server's IP)" : ""}`);
    return body;
  }

  async accounts(): Promise<V2Account[]> {
    const out: V2Account[] = [];
    let path: string | undefined = "/v2/accounts?limit=300";
    for (let page = 0; path && page < 10; page++) {
      const r: { data: V2Account[]; pagination?: { next_uri?: string | null } } = await this.get(path);
      out.push(...r.data);
      path = r.pagination?.next_uri ?? undefined;
    }
    return out;
  }

  /** Non-zero balances with a USD value from Coinbase's public spot price. */
  async balances(): Promise<{ currency: string; amount: number; usd?: number; account: string }[]> {
    const held = (await this.accounts()).filter((a) => Number(a.balance.amount) > 0);
    const rows = await Promise.all(
      held.slice(0, 40).map(async (a) => {
        const cur = code(a);
        let usd: number | undefined;
        if (cur === "USD" || cur === "USDC") usd = Number(a.balance.amount);
        else {
          const p = await fetch(`https://${HOST}/v2/prices/${encodeURIComponent(cur)}-USD/spot`, { signal: AbortSignal.timeout(10_000) })
            .then((r) => (r.ok ? (r.json() as Promise<{ data: { amount: string } }>) : undefined))
            .catch(() => undefined);
          if (p) usd = Number(p.data.amount) * Number(a.balance.amount);
        }
        return { currency: cur, amount: Number(a.balance.amount), usd: usd === undefined ? undefined : Math.round(usd * 100) / 100, account: a.name };
      }),
    );
    return rows.sort((x, y) => (y.usd ?? 0) - (x.usd ?? 0));
  }

  /** Coinbase's Ethereum-mainnet deposit address for an asset, as the API reports it now. */
  async liveDepositAddress(asset: string): Promise<Address> {
    const cur = asset.toUpperCase();
    // An asset can have several accounts ("Staked ETH" and "ETH Wallet" are both ETH): deposits go
    // to the plain wallet, never a staking or vault account.
    const candidates = (await this.accounts()).filter((a) => code(a) === cur && a.type === "wallet" && !/stak|vault|earn|reward/i.test(a.name));
    const acct = candidates.find((a) => a.name.toLowerCase() === `${cur.toLowerCase()} wallet`) ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (!acct) throw new Error(candidates.length ? `several Coinbase ${cur} accounts and none is the plain "${cur} Wallet"; not guessing` : `no Coinbase ${cur} account`);
    const r = await this.get<{ data: { address: string; network?: string; created_at?: string }[] }>(`/v2/accounts/${encodeURIComponent(acct.id)}/addresses`);
    const eth = r.data
      .filter((a) => isAddress(a.address) && (!a.network || /^(ethereum|eth)$/i.test(a.network)))
      .sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""));
    if (!eth.length) throw new Error(`Coinbase has no Ethereum deposit address for ${cur} yet: open Receive → ${cur} → Ethereum in the Coinbase app once, then try again`);
    return getAddress(eth[0]!.address);
  }

  pinned(asset: string): Address | undefined {
    const v = kvGet(this.db, `coinbase.pinned.${asset.toUpperCase()}`);
    return v ? (v as Address) : undefined;
  }

  pin(asset: string, address: Address): void {
    kvSet(this.db, `coinbase.pinned.${asset.toUpperCase()}`, getAddress(address));
  }

  /**
   * The address to send an asset to on Coinbase: the live one, which must match the pin
   * (when there is one). `firstUse` means there's no pin yet; the caller pins after approval.
   */
  async depositAddress(asset: string): Promise<{ address: Address; firstUse: boolean }> {
    const live = await this.liveDepositAddress(asset);
    const pin = this.pinned(asset);
    if (pin && pin.toLowerCase() !== live.toLowerCase())
      throw new Error(
        `Coinbase now reports a different ${asset.toUpperCase()} deposit address (${live}) than the one used before (${pin}). Not using either until the owner checks it in the Coinbase app (Receive → ${asset.toUpperCase()} → Ethereum) and confirms with coinbase_repin.`,
      );
    return { address: live, firstUse: !pin };
  }
}
