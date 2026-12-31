import { createCipheriv, createECDH, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DB } from "./db.js";
import { audit, kvGet, kvSet } from "./db.js";
import { log } from "./log.js";
import { forPlainChannel, PART } from "./markdown.js";
import { cardBody, mayBeCard, readCard } from "./cards.js";
import type { Channel, InboundMessage, OutKind } from "./channels/types.js";

// Web Push for the app (mormo.pasiphae.io installed on the home screen, or a desktop browser).
// The app is the owner's main client. A messaging app, if one is set up (Signal, which is deprecated,
// or iMessage), mirrors what the owner chooses (everything, only urgent and critical alerts, or
// nothing) and catches any message a push couldn't deliver.
//
// No dependency: VAPID (RFC 8292) is an ES256 JWT signed with a P-256 key kept in secrets/
// (0600), and each payload is encrypted to its subscription per RFC 8291 (aes128gcm, RFC 8188),
// all with node:crypto. The push service (Apple's, Google's, Mozilla's) sees only ciphertext,
// timing and size.
//
// What a push carries is short on purpose: a system message's card title and its kind and
// status ("Self-edit #57 ready: …" / "Self-edit #57 · ready"), or a title by kind ("Approval
// waiting", "Reminder") and a preview, each at most PREVIEW characters with links, codes and
// long numbers taken out, and the path to open. An approval's push names its batch, never its code or items; the
// card behind it still needs a passkey. Everything else is fetched over the tailnet when the
// owner opens the app.
//
// Subscriptions are per device, and only for known push services over https, so the browser
// can't point Mormo at the tailnet or the server's own ports. A subscription past its
// expiration time, or one the push service answers 404 or 410 for, is deleted.

export const PUSH_SCHEMA = `
-- One row per device that turned on notifications in the app.
CREATE TABLE IF NOT EXISTS push_subs (
  id INTEGER PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  device TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  last_ok_at INTEGER,
  failures INTEGER NOT NULL DEFAULT 0
);
`;

/** How much of a message a notification may show. */
export const PREVIEW = 90;
/** How long a push service keeps an undelivered push (the phone is off). */
const TTL_S = 24 * 3600;
const SEND_TIMEOUT_MS = 10_000;
/** A device answering anything but 404/410 this many times in a row is dropped too. */
const MAX_FAILURES = 20;

/** Push services the browsers use. A subscription elsewhere is refused. */
const PUSH_HOSTS = [/\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];

// ── Keys ──────────────────────────────────────────────────────────────────────

export interface Vapid {
  privateKey: KeyObject;
  /** The uncompressed P-256 public key, base64url: the browser's applicationServerKey. */
  publicKey: string;
}

/** The VAPID key pair at `file`, made on first use and kept 0600 like every other secret. */
export function loadVapid(file: string): Vapid {
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    writeFileSync(file, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600, flag: "wx" });
    log.info("push: made VAPID keys", { file });
  }
  const mode = statSync(file).mode & 0o777;
  if (mode & 0o077) chmodSync(file, 0o600);
  const jwk = JSON.parse(readFileSync(file, "utf8")) as { kty: string; crv: string; d: string; x: string; y: string };
  const privateKey = createPrivateKey({ key: jwk, format: "jwk" });
  return { privateKey, publicKey: rawPublic(createPublicKey(privateKey)) };
}

function rawPublic(k: KeyObject): string {
  const j = k.export({ format: "jwk" }) as { x: string; y: string };
  return Buffer.concat([Buffer.from([4]), Buffer.from(j.x, "base64url"), Buffer.from(j.y, "base64url")]).toString("base64url");
}

/** The VAPID Authorization header for one push service (RFC 8292): an ES256 JWT, 12 hours. */
export function vapidAuth(v: Vapid, endpoint: string, subject: string, now = Date.now()): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${b64({ typ: "JWT", alg: "ES256" })}.${b64({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })}`;
  const sig = sign("sha256", Buffer.from(body), { key: v.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `vapid t=${body}.${sig}, k=${v.publicKey}`;
}

// ── Encryption (RFC 8291) ─────────────────────────────────────────────────────

/**
 * The payload encrypted to one subscription: aes128gcm, a single record. `fixed` is for tests
 * only (a known salt and sender key).
 */
export function encrypt(payload: Buffer, p256dh: string, authSecret: string, fixed?: { salt: Buffer; privateKey: Buffer }): Buffer {
  const ua = Buffer.from(p256dh, "base64url");
  const auth = Buffer.from(authSecret, "base64url");
  if (ua.length !== 65 || ua[0] !== 4) throw new Error("bad p256dh key");
  if (auth.length !== 16) throw new Error("bad auth secret");
  const ecdh = createECDH("prime256v1");
  if (fixed) ecdh.setPrivateKey(fixed.privateKey);
  else ecdh.generateKeys();
  const as = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(ua);
  const salt = fixed?.salt ?? randomBytes(16);
  const ikm = Buffer.from(hkdfSync("sha256", shared, auth, Buffer.concat([Buffer.from("WebPush: info\0"), ua, as]), 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  // 0x02 marks the last (only) record; no padding.
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([as.length]), as, body]);
}

// ── What a push says ──────────────────────────────────────────────────────────

export type Severity = "notify" | "urgent" | "critical";

/** One notification: what the phone shows and where a tap goes. Nothing else is sent. */
export interface Note {
  kind: OutKind;
  severity?: Severity;
  title: string;
  body: string;
  /** A path on the app's origin. */
  url: string;
  /** Same tag replaces the earlier notification (an alert's repeats). */
  tag?: string;
}

const CODE = /\(code ([ACDEFHJKMNPRTVWXY3479]{4})\)/;
const ALERT = /^\S+ (NOTIFY|URGENT|CRITICAL) #(\d+)/;
const TITLES: Record<OutKind, string> = { reply: "Mormo", approval: "Approval waiting", alert: "Alert", reminder: "Reminder", brief: "Brief", task: "Task result", notice: "Mormo" };

/**
 * A short, safe preview of a message: no links (an enrollment link is a one-time key), no
 * approval codes, no run of digits long enough to be an account or a one-time code, one line.
 */
export function preview(text: string, max = PREVIEW): string {
  const t = text
    .replace(/\bhttps?:\/\/\S+/gi, "")
    .replace(/\(code [A-Z0-9]{4}\)/g, "")
    .replace(/\b(yes|no) [ACDEFHJKMNPRTVWXY3479]{4}\b/gi, "")
    // Any word that could be a code, open or closed ("Done (K7FA)."): a few lost words beat a leak.
    .replace(/\b[ACDEFHJKMNPRTVWXY3479]{4}\b/g, "")
    .replace(/\d[\d -]{4,}\d/g, "…")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/**
 * A reminder's, task's or watch's push: its title cut at a word, then the rest of the title and
 * what the card says. These are read on the lock screen, so the words matter more than "due".
 */
function contentNote(title: string, text: string): { title: string; body: string } {
  const full = preview(title, Infinity);
  const cut = full.length <= 60 ? full.length : Math.max(full.lastIndexOf(" ", 59), 0) || 59;
  const said: string[] = [];
  // The card's own text only: it stops at the time line, before the fields and the link.
  for (const l of forPlainChannel(cardBody(text.split(PART)[0]!)).split("\n")) {
    if (/^\d{4}-\d\d-\d\d \d\d:\d\d UTC\b/.test(l)) break;
    said.push(l);
  }
  const rest = full.slice(cut).trim();
  return { title: rest ? `${full.slice(0, cut)}…` : full, body: preview([rest && `…${rest}`, said.join(" ")].filter(Boolean).join(" ")) };
}

/**
 * What kind a message is and how its push reads. The sender's kind when it gave one; an approval
 * or an alert is also known by its text (the code line, the alert header), since those come from
 * code in fixed shapes. `batchOf` maps an approval's code to its batch, for the tap to open.
 */
export function noteFor(text: string, kind: OutKind | undefined, batchOf: (code: string) => number | undefined = () => undefined): Note {
  // The usual "(code K7FA)" line, or a bare "yes K7FA" that names a real batch (a requeue offer).
  const typed = /\byes ([ACDEFHJKMNPRTVWXY3479]{4})\b/.exec(text)?.[1];
  const code = CODE.exec(text)?.[1] ?? (typed && batchOf(typed) ? typed : undefined);
  if (code) {
    const batch = batchOf(code);
    return { kind: "approval", title: TITLES.approval, body: batch ? `Batch ${batch}: open the app to review it.` : "Open the app to review it.", url: batch ? `/app/inbox#batch-${batch}` : "/app/inbox", tag: batch ? `approval-${batch}` : undefined };
  }
  // A system message's card (src/cards.ts) is named by its own title and status.
  // Only a kind Mormo's code names can be one: a reply that looks like an alert stays a reply.
  const card = mayBeCard(kind) ? readCard(text) : undefined;
  const cardAlert = card && /^Alert #(\d+)$/.exec(card.kind);
  const sev = card && /^(notify|urgent|critical)\b/.exec(card.status);
  if (cardAlert && sev) {
    const severity = sev[1] as Severity;
    return { kind: "alert", severity, title: preview(card.title, 60) || `Alert #${cardAlert[1]}`, body: preview(`${card.kind} · ${card.status}`), url: severity === "notify" ? "/" : `/app/inbox#alert-${cardAlert[1]}`, tag: `alert-${cardAlert[1]}` };
  }
  if (card) {
    const k = kind ?? "notice";
    if (/^(Reminder|Task|Watch) #\d+$/.test(card.kind)) {
      const n = contentNote(card.title, text);
      return { kind: k, title: n.title || TITLES[k], body: n.body || preview(`${card.kind} · ${card.status}`), url: "/" };
    }
    return { kind: k, title: preview(card.title, 60) || TITLES[k], body: preview(`${card.kind} · ${card.status}`), url: "/" };
  }
  const alert = mayBeCard(kind) ? ALERT.exec(text) : null;
  if (alert) {
    const severity = alert[1]!.toLowerCase() as Severity;
    const title = text.split("\n")[1] ?? "";
    return { kind: "alert", severity, title: `Alert #${alert[2]}${severity === "notify" ? "" : ` · ${severity}`}`, body: preview(title), url: "/", tag: `alert-${alert[2]}` };
  }
  const k = kind ?? "reply";
  // A notification shows text, not markup: the preview reads like the Signal copy.
  return { kind: k, title: TITLES[k], body: preview(forPlainChannel(text)) || "Open the app to read it.", url: "/" };
}

// ── Subscriptions and sending ─────────────────────────────────────────────────

export interface Subscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  expirationTime?: number | null;
}

interface SubRow {
  id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  device: string;
  created_at: number;
  expires_at: number | null;
}

export interface SendResult {
  delivered: number;
  failed: number;
  pruned: number;
}

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: Buffer; signal: AbortSignal }) => Promise<{ status: number }>;

/** The page's name for a device ("iPhone Safari"), cut to plain characters: it ends up in an alert. */
export function deviceLabel(device: string): string {
  return String(device).replace(/[^\w .()/-]/g, "").trim().slice(0, 40) || "device";
}

/** Whether an endpoint is a push service's, over https. */
export function allowedEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === "https:" && !u.username && !u.password && (u.port === "" || u.port === "443") && PUSH_HOSTS.some((h) => h.test(u.hostname));
  } catch {
    return false;
  }
}

export class WebPush {
  private fetch: Fetch;
  private now: () => number;

  constructor(
    private d: {
      db: DB;
      vapid: Vapid;
      /** VAPID's contact: the app's https URL. */
      subject: string;
      fetch?: Fetch;
      now?: () => number;
    },
  ) {
    d.db.exec(PUSH_SCHEMA);
    this.fetch = d.fetch ?? ((url, init) => fetch(url, init));
    this.now = d.now ?? Date.now;
  }

  get publicKey(): string {
    return this.d.vapid.publicKey;
  }

  /** Devices with a live subscription. */
  count(now = this.now()): number {
    return (this.d.db.prepare("SELECT COUNT(*) AS n FROM push_subs WHERE expires_at IS NULL OR expires_at > ?").get(now) as { n: number }).n;
  }

  has(endpoint: string): boolean {
    return !!this.d.db.prepare("SELECT 1 FROM push_subs WHERE endpoint = ?").get(endpoint);
  }

  /** Save a device's subscription; true when it's new. Throws on anything that isn't a real one. */
  subscribe(s: Subscription, device: string): boolean {
    if (!s || typeof s.endpoint !== "string" || s.endpoint.length > 1024 || !allowedEndpoint(s.endpoint)) throw new Error("not a push service this app accepts");
    const p256dh = String(s.keys?.p256dh ?? ""), auth = String(s.keys?.auth ?? "");
    if (Buffer.from(p256dh, "base64url").length !== 65 || Buffer.from(auth, "base64url").length !== 16) throw new Error("bad subscription keys");
    const expires = typeof s.expirationTime === "number" && Number.isFinite(s.expirationTime) ? Math.floor(s.expirationTime) : null;
    const isNew = !this.has(s.endpoint);
    this.d.db
      .prepare(
        "INSERT INTO push_subs(endpoint, p256dh, auth, device, created_at, expires_at) VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, device = excluded.device, expires_at = excluded.expires_at, failures = 0",
      )
      .run(s.endpoint, p256dh, auth, deviceLabel(device), this.now(), expires);
    if (isNew) audit(this.d.db, "push.subscribed", { device: deviceLabel(device) });
    return isNew;
  }

  unsubscribe(endpoint: string): void {
    this.d.db.prepare("DELETE FROM push_subs WHERE endpoint = ?").run(endpoint);
  }

  /** Every device off at once: the owner doesn't recognize one. */
  unsubscribeAll(): void {
    const n = Number(this.d.db.prepare("DELETE FROM push_subs").run().changes);
    audit(this.d.db, "push.cleared", { n });
  }

  /** Drop subscriptions past their expiration time. Returns how many went. */
  prune(now = this.now()): number {
    const n = Number(this.d.db.prepare("DELETE FROM push_subs WHERE expires_at IS NOT NULL AND expires_at <= ?").run(now).changes);
    if (n) log.info("push: pruned expired subscriptions", { n });
    return n;
  }

  /** Push one note to every device (or just `only`). */
  async send(note: Note, only?: string): Promise<SendResult> {
    const now = this.now();
    const pruned = this.prune(now);
    const subs = (this.d.db.prepare("SELECT * FROM push_subs").all() as unknown as SubRow[]).filter((s) => !only || s.endpoint === only);
    const body = Buffer.from(JSON.stringify({ title: note.title, body: note.body, url: note.url, tag: note.tag }));
    const results = await Promise.all(subs.map((s) => this.one(s, body, note)));
    return { delivered: results.filter((r) => r === "ok").length, failed: results.filter((r) => r === "failed").length, pruned: pruned + results.filter((r) => r === "gone").length };
  }

  private async one(s: SubRow, body: Buffer, note: Note): Promise<"ok" | "gone" | "failed"> {
    try {
      const r = await this.fetch(s.endpoint, {
        method: "POST",
        headers: {
          Authorization: vapidAuth(this.d.vapid, s.endpoint, this.d.subject, this.now()),
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          TTL: String(TTL_S),
          Urgency: note.kind === "approval" || note.severity === "urgent" || note.severity === "critical" ? "high" : "normal",
        },
        body: encrypt(body, s.p256dh, s.auth),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (r.status >= 200 && r.status < 300) {
        this.d.db.prepare("UPDATE push_subs SET last_ok_at = ?, failures = 0 WHERE id = ?").run(this.now(), s.id);
        return "ok";
      }
      // The subscription is gone (the owner turned notifications off, or reinstalled the app).
      if (r.status === 404 || r.status === 410) {
        this.unsubscribe(s.endpoint);
        log.info("push: removed a dead subscription", { device: s.device, status: r.status });
        audit(this.d.db, "push.pruned", { device: s.device, status: r.status });
        return "gone";
      }
      log.warn("push: not delivered", { device: s.device, status: r.status });
    } catch (e) {
      log.warn("push: not delivered", { device: s.device, error: String(e) });
    }
    const f = this.d.db.prepare("UPDATE push_subs SET failures = failures + 1 WHERE id = ? RETURNING failures").get(s.id) as { failures: number } | undefined;
    if (f && f.failures >= MAX_FAILURES) {
      this.unsubscribe(s.endpoint);
      log.warn("push: removed a subscription that kept failing", { device: s.device });
    }
    return "failed";
  }
}

// ── The router: push first, a messaging app as mirror and fallback ─────────────────────

/** What Signal (and any other adapter) still gets once push is on. */
export type Mirror = "all" | "urgent" | "off";
export const MIRRORS: readonly Mirror[] = ["all", "urgent", "off"];
const MIRROR_KEY = "push.mirror";

export function getMirror(db: DB): Mirror {
  const v = kvGet(db, MIRROR_KEY) as Mirror | undefined;
  return v && MIRRORS.includes(v) ? v : "all";
}

export function setMirror(db: DB, m: Mirror): void {
  if (!MIRRORS.includes(m)) throw new Error("mirror is all, urgent or off");
  kvSet(db, MIRROR_KEY, m);
}

/** What the app's settings can do with push (src/app-chat.ts). */
export interface PushSettings {
  publicKey: string;
  count(): number;
  has(endpoint: string): boolean;
  /** True when the device is new. */
  subscribe(s: Subscription, device: string): boolean;
  unsubscribe(endpoint: string): void;
  unsubscribeAll(): void;
  test(endpoint: string): Promise<SendResult>;
  mirror(): Mirror;
  /** What the mirror setting is about, as the owner reads it ("Signal (being retired)"); absent: nothing is set up to mirror to. */
  mirrorTo?: string;
  setMirror(m: Mirror): void;
}

/**
 * The settings over one WebPush and the kv store. `onNew` hears of each new device: a new place
 * that gets previews is worth telling the owner about, the way a new passkey is.
 */
export function pushSettings(push: WebPush, db: DB, onNew?: (device: string) => void, mirrorTo?: string): PushSettings {
  return {
    ...(mirrorTo ? { mirrorTo } : {}),
    publicKey: push.publicKey,
    count: () => push.count(),
    has: (e) => push.has(e),
    subscribe: (s, device) => {
      const added = push.subscribe(s, device);
      if (added) onNew?.(deviceLabel(device));
      return added;
    },
    unsubscribe: (e) => push.unsubscribe(e),
    unsubscribeAll: () => push.unsubscribeAll(),
    test: (e) => push.send({ kind: "notice", title: "Mormo", body: "Test notification: push works on this device.", url: "/", tag: "test" }, e),
    mirror: () => getMirror(db),
    setMirror: (m) => setMirror(db, m),
  };
}

/** While the owner is writing on Signal, replies go back there whatever the mirror says. */
const ADAPTER_CONVERSATION_MS = 30 * 60_000;

export interface RouterDeps {
  push: Pick<WebPush, "send" | "count">;
  mirror: () => Mirror;
  /** True while the app is open on screen: it shows the message itself, no push needed. */
  appOpen?: () => boolean;
  batchOf?: (code: string) => number | undefined;
  now?: () => number;
}

/**
 * The channel Mormo sends through: every message goes out as a push, and the adapters (Signal,
 * iMessage, the Mac window) get it when the mirror setting says so, when the owner is talking
 * there, or when the push couldn't be delivered to any device. With no device subscribed,
 * everything goes to the adapters. Pushes are skipped while the app is open on screen, except
 * urgent and critical alerts. With no adapter the app's chat has every message and file, so
 * having no device to notify is an error only for those alerts.
 */
export class PushRouter implements Channel {
  readonly name: string;
  private lastAdapterAt = 0;
  private now: () => number;

  constructor(
    private adapters: Channel | undefined,
    private d: RouterDeps,
  ) {
    this.name = adapters ? `push+${adapters.name}` : "push";
    this.now = d.now ?? Date.now;
  }

  async start(onMessage: (msg: InboundMessage) => void): Promise<void> {
    await this.adapters?.start((msg) => {
      this.lastAdapterAt = this.now();
      onMessage(msg);
    });
  }

  /** Whether this message also goes to the adapters, given how its push went. */
  private mirrorTo(note: Note, pushed: boolean): boolean {
    if (!pushed) return true;
    if (this.now() - this.lastAdapterAt < ADAPTER_CONVERSATION_MS) return true;
    const m = this.d.mirror();
    return m === "all" || (m === "urgent" && (note.severity === "urgent" || note.severity === "critical"));
  }

  async send(text: string, files?: string[], kind?: OutKind): Promise<void> {
    const note = noteFor(text, kind, this.d.batchOf);
    const loud = note.severity === "urgent" || note.severity === "critical";
    let pushed = false;
    if (this.d.appOpen?.() && !loud) pushed = true;
    else if (this.d.push.count() > 0) {
      try {
        pushed = (await this.d.push.send(note)).delivered > 0;
      } catch (e) {
        log.warn("push: send failed", { error: String(e) });
      }
      if (!pushed) log.warn("push: not delivered to any device; sending on the adapters", { kind: note.kind });
    }
    if (!this.adapters) {
      if (pushed) return;
      if (loud || this.d.push.count() > 0) throw new Error("not delivered to any device, and there is no other channel; it's in the app's chat");
      return void log.info("push: no device has notifications on; the message is in the app's chat", { kind: note.kind });
    }
    if (!this.mirrorTo(note, pushed)) return;
    try {
      await this.adapters.send(text, files, kind);
    } catch (e) {
      // The owner has it already when the push went out; a mirror failing is a warning.
      if (!pushed) throw e;
      log.warn("push: the mirror send failed", { channel: this.adapters.name, error: String(e) });
    }
  }

  available(): boolean {
    return true;
  }

  async typing(on: boolean): Promise<void> {
    await this.adapters?.typing?.(on);
  }

  async stop(): Promise<void> {
    await this.adapters?.stop();
  }
}
