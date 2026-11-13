// A uniform view over every mailbox Mormo can see. Each account is labelled and
// kept apart: work mail goes through Google's API with work credentials, personal
// mail through Proton Bridge on loopback, and nothing crosses between them.

export interface MailSummary {
  account: string;
  id: string;
  from: string;
  to: string;
  subject: string;
  date: number;
  snippet: string;
  unread: boolean;
}

export interface AttachmentInfo {
  index: number;
  filename: string;
  contentType: string;
  size: number;
}

export interface AttachmentData {
  filename: string;
  contentType: string;
  data: Buffer;
}

export interface MailMessage extends MailSummary {
  text: string;
  attachments?: AttachmentInfo[];
  messageId?: string;
  references?: string;
  /** Authentication-Results header(s) added by the receiving server (DKIM/SPF/DMARC verdicts). */
  authResults?: string;
  threadId?: string;
}

/** Just enough of a message to thread it. */
export interface HeaderInfo {
  id: string;
  messageId: string;
  inReplyTo?: string;
  references: string[];
  from: string;
  fromAddress: string;
  to: string;
  subject: string;
  date: number;
  outbound: boolean;
  /** Has List-Unsubscribe / List-Id / Precedence: bulk / Auto-Submitted: sent by a list or a machine. */
  bulk: boolean;
}

/** An inbox message as bulk cleanup sees it: envelope only, no body. */
export interface OldMessage {
  id: string;
  from: string;
  fromAddress: string;
  subject: string;
  date: number;
}

export interface MailQuery {
  text?: string;
  from?: string;
  sinceDays?: number;
  unreadOnly?: boolean;
  max: number;
}

export interface Draft {
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  replyToId?: string;
}

export interface MailAccount {
  readonly name: string;
  readonly label: string;
  readonly kind: "gmail" | "imap";
  readonly triage: boolean;
  readonly canSend: boolean;
  search(q: MailQuery): Promise<MailSummary[]>;
  read(id: string): Promise<MailMessage>;
  /** One attachment's bytes, by its index from read(). */
  attachment(id: string, index: number): Promise<AttachmentData>;
  draft(d: Draft): Promise<string>;
  /** Headers of all mail in and out over the last N days (for the follow-up tracker). */
  scanHeaders?(sinceDays: number): Promise<HeaderInfo[]>;
  /** Move messages out of the inbox. Returns where each one went, for undo. */
  archive?(ids: string[]): Promise<{ from: string; to: string }[]>;
  /**
   * Inbox messages received before the cutoff, searched server-side. Starred (flagged)
   * messages are only counted, never listed: the owner marked them to keep.
   */
  olderThan?(before: Date): Promise<{ messages: OldMessage[]; flagged: number }>;
  /** Move archived messages back to the inbox (undo). */
  restore?(ids: string[]): Promise<number>;
  send?(d: Draft): Promise<string>;
  /** Inbox messages that arrived after the cursor. Returns the new cursor. */
  fetchNew(cursor: string | undefined): Promise<{ messages: MailMessage[]; cursor: string }>;
}

const clean = (s: string) => s.replace(/[\r\n]+/g, " ").trim();

function encodeHeader(s: string): string {
  const v = clean(s);
  // RFC 2047 encoded-word for anything outside printable ASCII.
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, "utf8").toString("base64")}?=`;
}

const ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

export function validateAddresses(list: string[]): string[] {
  for (const a of list) if (!ADDRESS.test(a.trim())) throw new Error(`not a plain email address: ${a}`);
  return list.map((a) => a.trim());
}

/** Build an RFC 5322 message. Header values are stripped of CR/LF to block header injection. */
export function buildRfc822(opts: {
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string;
}): string {
  const headers = [
    `From: ${clean(opts.from)}`,
    `To: ${validateAddresses(opts.to).join(", ")}`,
    ...(opts.cc?.length ? [`Cc: ${validateAddresses(opts.cc).join(", ")}`] : []),
    `Subject: ${encodeHeader(opts.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    ...(opts.inReplyTo ? [`In-Reply-To: ${clean(opts.inReplyTo)}`] : []),
    ...(opts.references || opts.inReplyTo
      ? [`References: ${clean([opts.references, opts.inReplyTo].filter(Boolean).join(" "))}`]
      : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
  ];
  const b64 = Buffer.from(opts.body, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  return headers.join("\r\n") + "\r\n\r\n" + b64 + "\r\n";
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 <$1>")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + `\n[… ${s.length - max} more characters not shown]`;
}
