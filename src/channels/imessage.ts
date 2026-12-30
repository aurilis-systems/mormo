import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isTailnetIp } from "../integrations/chain.js";
import { log } from "../log.js"; import { forPlainChannel } from "../markdown.js"; // one line: docs cite this file's line numbers
import type { Attachment, Channel, InboundMessage } from "./types.js";

// iMessage through the relay on the Mac mini (src/relay). The relay does the owner
// check against Messages' own records (1:1 iMessage from the owner's Apple ID, never
// SMS) and can only ever send to the owner. This side re-checks what it can and
// keeps a cursor so a restart neither replays nor drops messages.

export interface IMessageOptions {
  relayUrl: string;
  token: string;
  ownerHandles: string[];
  attachmentsDir: string;
  cursor: { get: () => number | undefined; set: (rowid: number) => void };
}

interface RelayEvent {
  rowid: number;
  handle: string;
  service: string;
  text: string;
  at: number;
  attachments: { id: number; name: string; mime: string; size: number }[];
}

const norm = (h: string) => (h.includes("@") ? h.trim().toLowerCase() : h.replace(/[^\d+]/g, ""));

export function acceptRelayEvent(e: RelayEvent, ownerHandles: string[]): boolean {
  return e.service === "iMessage" && ownerHandles.map(norm).includes(norm(e.handle)) && (!!e.text || e.attachments.length > 0);
}

/** Minimal SSE reader: yields { id, data } per event. */
export async function* sseEvents(body: AsyncIterable<Uint8Array>): AsyncGenerator<{ id?: string; data: string }> {
  const decoder = new TextDecoder();
  let buf = "";
  let data: string[] = [];
  let id: string | undefined;
  for await (const part of body) {
    buf += decoder.decode(part, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (line === "") {
        if (data.length) yield { id, data: data.join("\n") };
        data = [];
        id = undefined;
      } else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      else if (line.startsWith("id:")) id = line.slice(3).trim();
    }
  }
}

export class IMessageChannel implements Channel {
  readonly name = "imessage";
  private abort = new AbortController();

  constructor(private o: IMessageOptions) {
    const u = new URL(o.relayUrl);
    if (u.protocol !== "http:" || (!isTailnetIp(u.hostname) && u.hostname !== "127.0.0.1"))
      throw new Error("imessage.relay_url must be the Mac's tailnet address (http://100.x.y.z:port)");
    if (o.token.length < 32) throw new Error("imessage relay token is too short");
    if (!o.ownerHandles.length) throw new Error("imessage.owner_handles must name the owner");
    mkdirSync(o.attachmentsDir, { recursive: true, mode: 0o700 });
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { Authorization: `Bearer ${this.o.token}`, ...extra };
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
        log.warn("imessage: relay stream dropped", { error: String(e) });
      }
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, 60_000);
    }
  }

  private async consume(onMessage: (msg: InboundMessage) => void): Promise<void> {
    // First ever connection: start from the relay's newest message (no history replay),
    // and pin that, so anything sent while the stream is down later still arrives.
    let after = this.o.cursor.get();
    if (after === undefined) {
      const h = await fetch(new URL("/health", this.o.relayUrl), { headers: this.headers(), signal: AbortSignal.timeout(10_000) });
      if (!h.ok) throw new Error(`health: HTTP ${h.status}`);
      after = ((await h.json()) as { head: number }).head;
      this.o.cursor.set(after);
    }
    const url = new URL("/events", this.o.relayUrl);
    if (after !== undefined) url.searchParams.set("after", String(after));
    const res = await fetch(url, { headers: this.headers({ Accept: "text/event-stream" }), signal: this.abort.signal });
    if (!res.ok || !res.body) throw new Error(`events: HTTP ${res.status}`);
    log.info("imessage: connected");
    for await (const ev of sseEvents(res.body)) {
      let e: RelayEvent;
      try {
        e = JSON.parse(ev.data);
      } catch {
        continue;
      }
      if (typeof e.rowid !== "number") continue;
      // A message that only reaches the Mac much later (it was offline) isn't run as a fresh command.
      if (Date.now() - e.at > 30 * 60_000) {
        log.warn("imessage: skipped a message older than 30 minutes", { rowid: e.rowid });
        this.o.cursor.set(e.rowid);
        continue;
      }
      if (!acceptRelayEvent(e, this.o.ownerHandles)) {
        log.warn("imessage: dropped event that failed the owner check", { rowid: e.rowid, service: e.service });
        this.o.cursor.set(e.rowid);
        continue;
      }
      const attachments: Attachment[] = [];
      for (const a of e.attachments) {
        try {
          attachments.push(await this.download(e.rowid, a));
        } catch (err) {
          log.warn("imessage: attachment download failed", { rowid: e.rowid, error: String(err) });
        }
      }
      // Advance first: a message that crashes handling shouldn't replay forever.
      this.o.cursor.set(e.rowid);
      onMessage({ text: e.text, attachments, ref: `imessage:${e.rowid}`, receivedAt: Date.now() });
    }
    throw new Error("events: stream ended");
  }

  private async download(rowid: number, a: RelayEvent["attachments"][number]): Promise<Attachment> {
    const res = await fetch(new URL(`/attachments/${a.id}`, this.o.relayUrl), { headers: this.headers(), signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = Buffer.from(await res.arrayBuffer());
    const name = decodeURIComponent(res.headers.get("x-filename") ?? a.name);
    const path = join(this.o.attachmentsDir, `${rowid}-${a.id}-${basename(name).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80)}`);
    writeFileSync(path, data, { mode: 0o600 });
    return { path, contentType: res.headers.get("content-type") ?? a.mime, filename: name, size: data.length };
  }

  async send(text: string, files?: string[]): Promise<void> {
    const body = JSON.stringify({ text: forPlainChannel(text) /* plain, as Signal gets it (src/markdown.ts) */, files: (files ?? []).map((p) => ({ name: basename(p).replace(/^[0-9a-f]{12}-/, ""), data: readFileSync(p).toString("base64") })) });
    const res = await fetch(new URL("/send", this.o.relayUrl), {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body,
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`imessage send: HTTP ${res.status}`);
  }

  async health(): Promise<void> {
    const res = await fetch(new URL("/health", this.o.relayUrl), { headers: this.headers(), signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }

  async stop(): Promise<void> {
    this.abort.abort();
  }
}
