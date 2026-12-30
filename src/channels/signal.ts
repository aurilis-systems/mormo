import { chunk, type Channel, type InboundMessage } from "./types.js";
import { log } from "../log.js"; import { forPlainChannel } from "../markdown.js"; // one line: docs cite this file's line numbers

// Talks to a local signal-cli daemon (`signal-cli -a <acct> daemon --http 127.0.0.1:8080`).
// The daemon must be bound to loopback: anything that can reach it can send as Mormo.
//
// Authentication: Signal's sealed sender and identity keys authenticate the sender
// end to end. We accept a message only when it is a direct (non-group) data message
// whose sourceUuid or sourceNumber is on the allowlist. Everything else is dropped
// and reported to `onRejected` so it lands in the audit log.

export interface SignalOptions {
  rpcUrl: string;
  /** signal-cli's --config directory; attachments land in <dir>/attachments/<id>. */
  dataDir: string;
  account: string;
  allowedNumbers: string[];
  allowedUuids: string[];
  onRejected?: (info: { source: string; reason: string }) => void;
}

interface Envelope {
  source?: string;
  sourceNumber?: string | null;
  sourceUuid?: string;
  timestamp?: number;
  dataMessage?: {
    timestamp?: number;
    message?: string | null;
    attachments?: { id?: string; contentType?: string; filename?: string | null; size?: number }[];
    groupInfo?: unknown;
    groupV2?: unknown;
  };
}

export function isOwner(env: Envelope, allowedNumbers: string[], allowedUuids: string[]): { ok: boolean; reason: string } {
  const dm = env.dataMessage;
  if (!dm) return { ok: false, reason: "not a data message" };
  if (dm.groupInfo || dm.groupV2) return { ok: false, reason: "group message" };
  const uuidOk = !!env.sourceUuid && allowedUuids.includes(env.sourceUuid);
  const numberOk = !!env.sourceNumber && allowedNumbers.includes(env.sourceNumber);
  if (!uuidOk && !numberOk) return { ok: false, reason: "sender not on allowlist" };
  const hasText = typeof dm.message === "string" && !!dm.message.trim();
  if (!hasText && !dm.attachments?.length) return { ok: false, reason: "empty message" };
  return { ok: true, reason: "" };
}

export class SignalChannel implements Channel {
  readonly name = "signal";
  private abort = new AbortController();
  private lastEventId: string | undefined;
  private rpcId = 0;

  constructor(private opts: SignalOptions) {
    const u = new URL(opts.rpcUrl);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(u.hostname))
      throw new Error("signal.rpc_url must point at loopback; the daemon must not be reachable from the network");
  }

  async start(onMessage: (msg: InboundMessage) => void): Promise<void> {
    void this.loop(onMessage);
  }

  private async loop(onMessage: (msg: InboundMessage) => void): Promise<void> {
    let backoff = 1000;
    while (!this.abort.signal.aborted) {
      try {
        await this.consume(onMessage);
        backoff = 1000;
      } catch (e) {
        if (this.abort.signal.aborted) return;
        log.warn("signal: event stream dropped", { error: String(e) });
      }
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, 60_000);
    }
  }

  private async consume(onMessage: (msg: InboundMessage) => void): Promise<void> {
    const headers: Record<string, string> = { Accept: "text/event-stream" };
    if (this.lastEventId) headers["Last-Event-ID"] = this.lastEventId;
    const res = await fetch(new URL("/api/v1/events", this.opts.rpcUrl), { headers, signal: this.abort.signal });
    if (!res.ok || !res.body) throw new Error(`events: HTTP ${res.status}`);
    log.info("signal: connected");

    const decoder = new TextDecoder();
    let buf = "";
    let data: string[] = [];
    let id: string | undefined;
    for await (const part of res.body) {
      buf += decoder.decode(part, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (line === "") {
          if (data.length) this.dispatch(data.join("\n"), onMessage);
          if (id) this.lastEventId = id;
          data = [];
          id = undefined;
        } else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        else if (line.startsWith("id:")) id = line.slice(3).trim();
      }
    }
    throw new Error("events: stream ended");
  }

  private dispatch(raw: string, onMessage: (msg: InboundMessage) => void): void {
    let payload: { envelope?: Envelope; account?: string; params?: { envelope?: Envelope; account?: string } };
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }
    const env = payload.envelope ?? payload.params?.envelope;
    const account = payload.account ?? payload.params?.account;
    if (!env) return;
    if (account && account !== this.opts.account) return;
    // Receipts, typing and sync messages carry no dataMessage; ignore them quietly.
    if (!env.dataMessage) return;
    const verdict = isOwner(env, this.opts.allowedNumbers, this.opts.allowedUuids);
    if (!verdict.ok) {
      if (verdict.reason !== "empty message")
        this.opts.onRejected?.({ source: env.sourceUuid ?? env.sourceNumber ?? "unknown", reason: verdict.reason });
      return;
    }
    const attachments = (env.dataMessage.attachments ?? [])
      .filter((a) => a.id && /^[A-Za-z0-9._-]+$/.test(a.id))
      .map((a) => ({ path: `${this.opts.dataDir}/attachments/${a.id}`, contentType: a.contentType ?? "application/octet-stream", filename: a.filename ?? undefined, size: a.size }));
    onMessage({
      text: (env.dataMessage.message ?? "").trim(),
      attachments,
      ref: String(env.timestamp ?? Date.now()),
      receivedAt: Date.now(),
    });
  }

  private async rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    const res = await fetch(new URL("/api/v1/rpc", this.opts.rpcUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method, params: { account: this.opts.account, ...params }, id: ++this.rpcId }),
    });
    const body = (await res.json()) as { result?: unknown; error?: { message: string } };
    if (body.error) throw new Error(`signal ${method}: ${body.error.message}`);
    return body.result;
  }

  private recipients(): Record<string, unknown> {
    // Prefer the UUID: it survives number changes. Only ever the owner.
    const r = this.opts.allowedUuids[0] ?? this.opts.allowedNumbers[0];
    return { recipient: [r] };
  }

  async send(text: string, files?: string[]): Promise<void> {
    const parts = chunk(forPlainChannel(text)); // Signal renders no markdown: the plain text it always got (src/markdown.ts)
    if (!parts.length) parts.push("");
    for (let i = 0; i < parts.length; i++) {
      const withFiles = i === parts.length - 1 && files?.length ? { attachments: files } : {};
      await this.rpc("send", { ...this.recipients(), message: parts[i], ...withFiles });
    }
  }

  /** The owner's identity trust level as signal-cli sees it (TRUSTED_VERIFIED when all is well). */
  async ownerTrust(): Promise<string | undefined> {
    const ids = (await this.rpc("listIdentities", {})) as { uuid?: string; number?: string | null; trustLevel?: string }[];
    const mine = ids.filter((i) => (i.uuid && this.opts.allowedUuids.includes(i.uuid)) || (i.number && this.opts.allowedNumbers.includes(i.number)));
    if (!mine.length) return undefined;
    // Several entries can exist for one person; any unverified one means the current key isn't verified.
    return mine.find((i) => i.trustLevel !== "TRUSTED_VERIFIED")?.trustLevel ?? "TRUSTED_VERIFIED";
  }

  /**
   * Set Mormo's own profile avatar. Only the avatar is sent: signal-cli keeps every field it
   * isn't given, so the profile name and the rest stay as they are. `path` is read by the
   * daemon, so it must be a file signal-cli can see.
   */
  async setAvatar(path: string): Promise<void> {
    await this.rpc("updateProfile", { avatar: path });
  }

  async typing(on: boolean): Promise<void> {
    try {
      await this.rpc("sendTyping", { ...this.recipients(), stop: !on });
    } catch {
      /* cosmetic */
    }
  }

  async stop(): Promise<void> {
    this.abort.abort();
  }
}
