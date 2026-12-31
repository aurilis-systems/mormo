// A channel is how Mormo reaches its owner beside the app: iMessage (via a relay on a Mac), and
// Signal, which came first and is deprecated (docs/signal.md). The core never sees transport details, and a
// channel only ever delivers messages it has already authenticated as the owner.

export interface Attachment {
  /** Local file path, readable by Mormo. */
  path: string;
  contentType: string;
  filename?: string;
  size?: number;
  /** The app chat's upload id (src/app-uploads.ts), so the thread can show the file and its transcript. */
  upload?: string;
}

export interface InboundMessage {
  text: string;
  attachments?: Attachment[];
  /** Transport-specific id of the message, for logs and receipts. */
  ref: string;
  receivedAt: number;
}

export interface Channel {
  readonly name: string;
  /** Start receiving. `onMessage` is only called for messages from the owner. */
  start(onMessage: (msg: InboundMessage) => void): Promise<void>;
  /** Send text to the owner, optionally with files (local paths); `kind` says what it is (src/push.ts). */
  send(text: string, files?: string[], kind?: OutKind): Promise<void>;
  /** False when the channel knows it can't deliver right now (the dash window is closed). */
  available?(): boolean;
  /** Best-effort "typing…" indicator. */
  typing?(on: boolean): Promise<void>;
  stop(): Promise<void>;
}

/** Split long text on paragraph, then line, then hard boundaries. */
export function chunk(text: string, max = 1800): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf(" ", max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * What an outbound message is, for its notification (src/push.ts). Approvals and alerts are also
 * known by their text; a sender names the others. Unnamed is a reply.
 */
export type OutKind = "reply" | "approval" | "alert" | "reminder" | "brief" | "task" | "notice";
