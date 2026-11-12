import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";

// Reads the Messages database on the Mac (~/Library/Messages/chat.db), read-only.
// The terminal or node binary running the relay needs Full Disk Access for this.
//
// Only one kind of message ever leaves this module: an incoming iMessage in a 1:1
// chat from one of the owner's handles. The filter lives in the SQL itself, so other
// conversations on the Mac are never read into the relay at all. SMS and RCS are
// excluded: their sender can be spoofed, while iMessage senders are authenticated
// by Apple's identity keys.

export interface RelayMessage {
  /** message.ROWID: increases monotonically, used as the event cursor. */
  rowid: number;
  guid: string;
  handle: string;
  service: string;
  text: string;
  at: number;
  attachments: RelayAttachment[];
}

export interface RelayAttachment {
  id: number;
  name: string;
  mime: string;
  size: number;
}

export interface ChatDbOptions {
  path?: string;
  /** The owner's Apple ID handles: phone numbers in E.164 and/or emails. */
  ownerHandles: string[];
  /** Mormo's own Apple ID handles. When set, only messages addressed to one of them count. */
  mormoHandles?: string[];
}

// Apple's epoch is 2001-01-01; modern macOS stores nanoseconds (too big for a JS
// number, so SQL converts to milliseconds first), very old versions seconds.
const APPLE_EPOCH_MS = 978_307_200_000;
const DATE_MS_SQL = "CASE WHEN m.date > 1000000000000 THEN m.date / 1000000 ELSE m.date * 1000 END";
export function appleDate(msSince2001: number | null): number {
  return msSince2001 === null ? 0 : APPLE_EPOCH_MS + Number(msSince2001);
}

/**
 * Text of messages that only have attributedBody (common since Ventura): an
 * NSAttributedString in Apple's typedstream format. The string follows the NSString
 * class reference as a '+' marker then a length (one byte, or 0x81 + uint16 LE,
 * or 0x82 + uint32 LE), then UTF-8 bytes.
 */
export function decodeAttributedBody(buf: Uint8Array | null): string {
  if (!buf) return "";
  const b = Buffer.from(buf);
  const at = b.indexOf("NSString");
  if (at < 0) return "";
  let p = b.indexOf(0x2b, at + 8);
  if (p < 0 || p > at + 20) return "";
  p++;
  let len = b[p++]!;
  if (len === 0x81) {
    len = b.readUInt16LE(p);
    p += 2;
  } else if (len === 0x82) {
    len = b.readUInt32LE(p);
    p += 4;
  }
  if (p + len > b.length) return "";
  return b.subarray(p, p + len).toString("utf8");
}

/** Phone numbers in chat.db are E.164; emails are case-insensitive. */
export function normalizeHandle(h: string): string {
  const s = h.trim();
  if (s.includes("@")) return s.toLowerCase();
  const digits = s.replace(/[^\d+]/g, "");
  return digits.startsWith("+") ? digits : `+1${digits.replace(/^1(?=\d{10}$)/, "")}`;
}

export class ChatDb {
  private db: DatabaseSync;
  private owner: string[];
  private mormo: string[];

  constructor(private opts: ChatDbOptions) {
    if (!opts.ownerHandles.length) throw new Error("relay: owner_handles must name the owner");
    this.owner = opts.ownerHandles.map(normalizeHandle);
    this.mormo = (opts.mormoHandles ?? []).map(normalizeHandle);
    this.db = new DatabaseSync(opts.path ?? `${homedir()}/Library/Messages/chat.db`, { readOnly: true });
  }

  private ownerFilter(): { sql: string; args: string[] } {
    const owner = this.owner.map(() => "?").join(",");
    const to = this.mormo.length ? ` AND (lower(m.destination_caller_id) IN (${this.mormo.map(() => "?").join(",")}) OR m.destination_caller_id IN (${this.mormo.map(() => "?").join(",")}))` : "";
    return {
      // style 45 = one-to-one chat (43 is a group). item_type 0 = an ordinary message;
      // associated_message_type 0 excludes tapbacks and other reactions.
      sql: `m.is_from_me = 0 AND m.service = 'iMessage' AND m.item_type = 0 AND COALESCE(m.associated_message_type, 0) = 0
        AND (lower(h.id) IN (${owner}) OR h.id IN (${owner}))
        AND c.style = 45 AND (SELECT COUNT(*) FROM chat_handle_join chj WHERE chj.chat_id = c.ROWID) = 1${to}`,
      args: [...this.owner, ...this.owner, ...this.mormo, ...this.mormo],
    };
  }

  /** The newest message id now: where a fresh connection starts, so old history isn't replayed. */
  head(): number {
    return Number((this.db.prepare("SELECT COALESCE(MAX(ROWID), 0) AS n FROM message").get() as { n: number }).n);
  }

  /** Owner messages after `rowid`, oldest first. */
  since(rowid: number, limit = 50): RelayMessage[] {
    const f = this.ownerFilter();
    const rows = this.db
      .prepare(
        `SELECT m.ROWID AS rowid, m.guid, h.id AS handle, m.service, m.text, m.attributedBody AS body, ${DATE_MS_SQL} AS date, m.cache_has_attachments AS has_att
         FROM message m
         JOIN handle h ON h.ROWID = m.handle_id
         JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
         JOIN chat c ON c.ROWID = cmj.chat_id
         WHERE m.ROWID > ? AND ${f.sql}
         ORDER BY m.ROWID LIMIT ?`,
      )
      .all(rowid, ...f.args, limit) as { rowid: number; guid: string; handle: string; service: string; text: string | null; body: Uint8Array | null; date: number; has_att: number }[];
    return rows.map((r) => {
      // U+FFFC is the placeholder Messages puts where an attachment sits in the text.
      const text = (r.text ?? decodeAttributedBody(r.body)).replace(/￼/g, "").trim();
      return { rowid: Number(r.rowid), guid: r.guid, handle: r.handle, service: r.service, text, at: appleDate(r.date), attachments: r.has_att ? this.attachmentsOf(Number(r.rowid)) : [] };
    });
  }

  private attachmentsOf(rowid: number): RelayAttachment[] {
    return (
      this.db
        .prepare(
          `SELECT a.ROWID AS id, COALESCE(a.transfer_name, 'file') AS name, COALESCE(a.mime_type, 'application/octet-stream') AS mime, COALESCE(a.total_bytes, 0) AS size
           FROM attachment a JOIN message_attachment_join maj ON maj.attachment_id = a.ROWID
           WHERE maj.message_id = ? AND a.filename IS NOT NULL`,
        )
        .all(rowid) as { id: number; name: string; mime: string; size: number }[]
    ).map((a) => ({ id: Number(a.id), name: a.name, mime: a.mime, size: Number(a.size) }));
  }

  /**
   * The file behind an attachment, only if it belongs to a message that passes the
   * owner filter: the API can't be used to read any other attachment on the Mac.
   */
  attachmentPath(id: number): { path: string; name: string; mime: string } | undefined {
    const f = this.ownerFilter();
    const r = this.db
      .prepare(
        `SELECT a.filename, COALESCE(a.transfer_name, 'file') AS name, COALESCE(a.mime_type, 'application/octet-stream') AS mime
         FROM attachment a
         JOIN message_attachment_join maj ON maj.attachment_id = a.ROWID
         JOIN message m ON m.ROWID = maj.message_id
         JOIN handle h ON h.ROWID = m.handle_id
         JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
         JOIN chat c ON c.ROWID = cmj.chat_id
         WHERE a.ROWID = ? AND ${f.sql} LIMIT 1`,
      )
      .get(id, ...f.args) as { filename: string; name: string; mime: string } | undefined;
    if (!r) return undefined;
    return { path: r.filename.replace(/^~(?=\/)/, homedir()), name: r.name, mime: r.mime };
  }

  close(): void {
    this.db.close();
  }
}
