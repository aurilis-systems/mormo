import { ImapFlow, type FetchMessageObject, type SearchObject } from "imapflow";
import { simpleParser } from "mailparser";

/** All Authentication-Results headers, as text (mailparser gives a string or an array). */
export function authResultsOf(headers: Map<string, unknown>): string | undefined {
  const v = headers.get("authentication-results");
  if (!v) return undefined;
  return (Array.isArray(v) ? v : [v]).map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n");
}
import nodemailer from "nodemailer";
import { type Config, type ImapAccountConfig, readSecret } from "../config.js";
import { buildRfc822, htmlToText, type AttachmentData, type HeaderInfo, type Draft, type MailAccount, type MailMessage, type MailQuery, type MailSummary, type OldMessage } from "./mail.js";

// IMAP access, built for Proton Mail Bridge running on the same host. Bridge
// decrypts locally and serves IMAP on loopback, so mail never leaves the box in
// the clear. Ids are "<mailbox>/<uidvalidity>/<uid>" so they stay unambiguous.

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);
/** UIDs per MOVE or FETCH command, so a backlog of thousands stays within server command limits. */
const CHUNK = 500;

/** Largest message read in full. Providers cap mail near 25 MB; anything far past that is hostile or broken. */
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/** Refuse before downloading: a message is fetched and parsed whole in memory. */
async function assertSize(c: ImapFlow, uid: number): Promise<void> {
  const s = await c.fetchOne(String(uid), { size: true, uid: true }, { uid: true });
  if (s && typeof s.size === "number" && s.size > MAX_MESSAGE_BYTES) {
    throw new Error(`message is ${Math.round(s.size / 1048576)} MB, over the ${MAX_MESSAGE_BYTES / 1048576} MB limit Mormo reads`);
  }
}

export class ImapAccount implements MailAccount {
  readonly kind = "imap" as const;
  readonly canSend: boolean;
  readonly name: string;
  readonly label: string;
  readonly triage: boolean;
  private password: string;

  constructor(cfg: Config, private acct: ImapAccountConfig) {
    this.name = acct.name;
    this.label = acct.label || acct.name;
    this.triage = acct.triage;
    this.canSend = acct.can_send;
    this.password = readSecret(cfg, acct.password_file);
  }

  private async with<T>(fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    const selfSigned = this.acct.allow_self_signed_localhost && LOOPBACK.has(this.acct.host);
    const client = new ImapFlow({
      host: this.acct.host,
      port: this.acct.port,
      secure: this.acct.secure,
      auth: { user: this.acct.user, pass: this.password },
      tls: selfSigned ? { rejectUnauthorized: false } : undefined,
      logger: false,
    });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.logout().catch(() => client.close());
    }
  }

  private summary(mailbox: string, validity: bigint, m: FetchMessageObject): MailSummary {
    const env = m.envelope;
    const addr = (list?: { name?: string; address?: string }[]) =>
      (list ?? []).map((a) => (a.name ? `${a.name} <${a.address}>` : a.address ?? "")).join(", ");
    return {
      account: this.name,
      id: `${mailbox}/${validity}/${m.uid}`,
      from: addr(env?.from),
      to: addr(env?.to),
      subject: env?.subject ?? "",
      date: env?.date ? +new Date(env.date) : 0,
      snippet: "",
      unread: !m.flags?.has("\\Seen"),
    };
  }

  async search(q: MailQuery): Promise<MailSummary[]> {
    return this.with(async (c) => {
      const lock = await c.getMailboxLock(this.acct.inbox);
      try {
        const criteria: SearchObject = {};
        if (q.text) criteria.text = q.text;
        if (q.from) criteria.from = q.from;
        if (q.sinceDays) criteria.since = new Date(Date.now() - q.sinceDays * 86400_000);
        if (q.unreadOnly) criteria.seen = false;
        const uids = ((await c.search(Object.keys(criteria).length ? criteria : { all: true }, { uid: true })) || []).slice(-q.max);
        if (!uids.length) return [];
        const validity = (c.mailbox && c.mailbox.uidValidity) || 0n;
        const out: MailSummary[] = [];
        for await (const m of c.fetch(uids, { envelope: true, flags: true, uid: true }, { uid: true }))
          out.push(this.summary(this.acct.inbox, validity, m));
        return out.sort((a, b) => b.date - a.date);
      } finally {
        lock.release();
      }
    });
  }

  private parseId(id: string): { mailbox: string; validity: string; uid: number } {
    // Canonical form only (no leading zeros), so one message can't have two ids that
    // look different to lookups keyed on the id string.
    const m = /^(.*)\/(0|[1-9]\d*)\/([1-9]\d*)$/.exec(id);
    if (!m) throw new Error(`bad message id: ${id}`);
    return { mailbox: m[1]!, validity: m[2]!, uid: Number(m[3]) };
  }

  private async parsed(id: string) {
    const { mailbox, validity, uid } = this.parseId(id);
    return this.with(async (c) => {
      const lock = await c.getMailboxLock(mailbox);
      try {
        if (String((c.mailbox && c.mailbox.uidValidity) || 0n) !== validity) throw new Error("mailbox changed; search again");
        await assertSize(c, uid);
        const m = await c.fetchOne(String(uid), { source: true, uid: true }, { uid: true });
        if (!m || !m.source) throw new Error("message not found");
        return simpleParser(m.source);
      } finally {
        lock.release();
      }
    });
  }

  async attachment(id: string, index: number): Promise<AttachmentData> {
    const a = (await this.parsed(id)).attachments[index];
    if (!a) throw new Error(`message has no attachment #${index}`);
    return { filename: a.filename ?? `attachment-${index}`, contentType: a.contentType, data: a.content };
  }

  async read(id: string): Promise<MailMessage> {
    const { mailbox, validity, uid } = this.parseId(id);
    return this.with(async (c) => {
      const lock = await c.getMailboxLock(mailbox);
      try {
        if (String((c.mailbox && c.mailbox.uidValidity) || 0n) !== validity) throw new Error("mailbox changed; search again");
        await assertSize(c, uid);
        const m = await c.fetchOne(String(uid), { envelope: true, flags: true, source: true, uid: true }, { uid: true });
        if (!m || !m.source) throw new Error("message not found");
        const parsed = await simpleParser(m.source);
        const text = parsed.text?.trim() || (parsed.html ? htmlToText(parsed.html) : "");
        const refs = parsed.references;
        return {
          ...this.summary(mailbox, BigInt(validity), m),
          snippet: text.slice(0, 200),
          text,
          attachments: parsed.attachments.map((a, index) => ({
            index,
            filename: a.filename ?? `attachment-${index}`,
            contentType: a.contentType,
            size: a.size,
          })),
          messageId: parsed.messageId,
          references: Array.isArray(refs) ? refs.join(" ") : refs,
          authResults: authResultsOf(parsed.headers),
        };
      } finally {
        lock.release();
      }
    });
  }

  async draft(d: Draft): Promise<string> {
    let inReplyTo: string | undefined, references: string | undefined;
    if (d.replyToId) {
      const orig = await this.read(d.replyToId);
      inReplyTo = orig.messageId;
      references = orig.references;
    }
    const raw = buildRfc822({ from: this.acct.user, to: d.to, cc: d.cc, subject: d.subject, body: d.body, inReplyTo, references });
    return this.with(async (c) => {
      const r = await c.append(this.acct.drafts, raw, ["\\Draft", "\\Seen"]);
      return r ? `${this.acct.drafts}/${r.uidValidity ?? 0}/${r.uid ?? 0}` : "";
    });
  }

  private headersIn(c: ImapFlow, mailbox: string, since: Date): Promise<HeaderInfo[]> {
    return (async () => {
      const lock = await c.getMailboxLock(mailbox);
      try {
        const validity = (c.mailbox && c.mailbox.uidValidity) || 0n;
        const uids = (await c.search({ since }, { uid: true })) || [];
        const mine = new Set([this.acct.user, ...this.acct.aliases].map((a) => a.toLowerCase()));
        const out: HeaderInfo[] = [];
        if (!uids.length) return out;
        for await (const m of c.fetch(uids.slice(-3000), { envelope: true, uid: true, headers: ["references", "list-unsubscribe", "list-id", "precedence", "auto-submitted"] }, { uid: true })) {
          const env = m.envelope;
          if (!env?.messageId) continue;
          const fromA = env.from?.[0];
          // Unfold continuation lines (RFC 5322), then read each header on its own line.
          const raw = (m.headers?.toString("utf8") ?? "").replace(/\r?\n[ \t]+/g, " ");
          const refLine = raw.split(/\r?\n/).find((l) => /^references:/i.test(l)) ?? "";
          const refs = refLine.match(/<[^>]+>/g) ?? [];
          const bulk = /^(list-unsubscribe|list-id):/im.test(raw) || /^precedence:\s*(bulk|list|junk)/im.test(raw) || /^auto-submitted:\s*(?!no\b)/im.test(raw);
          out.push({
            id: `${mailbox}/${validity}/${m.uid}`,
            messageId: env.messageId,
            inReplyTo: env.inReplyTo,
            references: refs,
            from: fromA ? (fromA.name ? `${fromA.name} <${fromA.address}>` : fromA.address ?? "") : "",
            fromAddress: (fromA?.address ?? "").toLowerCase(),
            to: (env.to ?? []).map((a) => a.address).join(", "),
            subject: env.subject ?? "",
            date: env.date ? +new Date(env.date) : 0,
            outbound: mine.has((fromA?.address ?? "").toLowerCase()),
            bulk,
          });
        }
        return out;
      } finally {
        lock.release();
      }
    })();
  }

  /** All Mail covers inbox, archive and sent in Proton; Sent is read too, to be sure of what's ours. */
  async scanHeaders(sinceDays: number): Promise<HeaderInfo[]> {
    const since = new Date(Date.now() - sinceDays * 86400_000);
    return this.with(async (c) => {
      // Errors propagate: callers close follow-ups based on what's missing, so a failed
      // folder read must never look like an empty mailbox.
      const all = await this.headersIn(c, this.acct.all_folder, since);
      const sent = await this.headersIn(c, this.acct.sent_folder, since);
      const sentIds = new Set(sent.map((h) => h.messageId));
      const byId = new Map<string, HeaderInfo>();
      for (const h of [...all, ...sent]) {
        const prev = byId.get(h.messageId);
        // Prefer the All Mail copy (its id is readable later); mark anything in Sent as outbound.
        byId.set(h.messageId, { ...(prev ?? h), outbound: (prev?.outbound ?? false) || h.outbound || sentIds.has(h.messageId) });
      }
      return [...byId.values()];
    });
  }

  /** Send through Bridge's loopback SMTP; Proton stores the sent copy itself. */
  async send(d: Draft): Promise<string> {
    if (!this.canSend) throw new Error(`${this.name} isn't set up to send`);
    let inReplyTo: string | undefined, references: string | undefined;
    if (d.replyToId) {
      const orig = await this.read(d.replyToId);
      inReplyTo = orig.messageId;
      references = orig.references;
    }
    const raw = buildRfc822({ from: this.acct.user, to: d.to, cc: d.cc, subject: d.subject, body: d.body, inReplyTo, references });
    const selfSigned = this.acct.allow_self_signed_localhost && LOOPBACK.has(this.acct.host);
    const transport = nodemailer.createTransport({
      host: this.acct.host,
      port: this.acct.smtp_port,
      secure: false,
      requireTLS: true,
      auth: { user: this.acct.user, pass: this.password },
      tls: selfSigned ? { rejectUnauthorized: false } : undefined,
    });
    try {
      const info = await transport.sendMail({ envelope: { from: this.acct.user, to: [...d.to, ...(d.cc ?? [])] }, raw });
      return info.messageId ?? "sent";
    } finally {
      transport.close();
    }
  }

  private async move(ids: string[], dest: string): Promise<{ from: string; to: string }[]> {
    const byBox = new Map<string, { validity: string; uids: number[] }>();
    for (const id of ids) {
      const p = this.parseId(id);
      const e = byBox.get(p.mailbox) ?? { validity: p.validity, uids: [] };
      if (e.validity !== p.validity) throw new Error("mixed mailbox versions; search again");
      e.uids.push(p.uid);
      byBox.set(p.mailbox, e);
    }
    const out: { from: string; to: string }[] = [];
    for (const [mailbox, { validity, uids }] of byBox) {
      if (mailbox === dest) continue;
      await this.with(async (c) => {
        const lock = await c.getMailboxLock(mailbox);
        try {
          if (String((c.mailbox && c.mailbox.uidValidity) || 0n) !== validity) throw new Error("mailbox changed; search again");
          for (let k = 0; k < uids.length; k += CHUNK) {
            const part = uids.slice(k, k + CHUNK);
            const r = await c.messageMove(part.join(","), dest, { uid: true });
            const map = (r && (r as { uidMap?: Map<number, number> }).uidMap) || new Map<number, number>();
            const destValidity = String((r && r.uidValidity) || 0n);
            for (const u of part) {
              const n = map.get(u);
              out.push({ from: `${mailbox}/${validity}/${u}`, to: n ? `${dest}/${destValidity}/${n}` : "" });
            }
          }
        } finally {
          lock.release();
        }
      });
    }
    return out;
  }

  async olderThan(before: Date): Promise<{ messages: OldMessage[]; flagged: number }> {
    return this.with(async (c) => {
      const lock = await c.getMailboxLock(this.acct.inbox);
      try {
        const validity = (c.mailbox && c.mailbox.uidValidity) || 0n;
        const uids = ((await c.search({ before, flagged: false }, { uid: true })) || []).sort((a, b) => a - b);
        const flagged = ((await c.search({ before, flagged: true }, { uid: true })) || []).length;
        const messages: OldMessage[] = [];
        for (let k = 0; k < uids.length; k += CHUNK) {
          for await (const m of c.fetch(uids.slice(k, k + CHUNK), { envelope: true, flags: true, uid: true }, { uid: true })) {
            // Starred between the search and this fetch: still the owner's to keep.
            if (m.flags?.has("\\Flagged")) continue;
            const s = this.summary(this.acct.inbox, validity, m);
            messages.push({ id: s.id, from: s.from, fromAddress: (m.envelope?.from?.[0]?.address ?? "").toLowerCase(), subject: s.subject, date: s.date });
          }
        }
        return { messages, flagged };
      } finally {
        lock.release();
      }
    });
  }

  async archive(ids: string[]): Promise<{ from: string; to: string }[]> {
    return this.move(ids, this.acct.archive_folder);
  }

  async restore(ids: string[]): Promise<number> {
    return (await this.move(ids.filter(Boolean), this.acct.inbox)).length;
  }

  async fetchNew(cursor: string | undefined): Promise<{ messages: MailMessage[]; cursor: string }> {
    // Cursor: "<uidvalidity>:<last uid>". A changed uidvalidity resets to the last two hours.
    const [cv, cu] = (cursor ?? "").split(":");
    const ids = await this.with(async (c) => {
      const lock = await c.getMailboxLock(this.acct.inbox);
      try {
        const validity = String((c.mailbox && c.mailbox.uidValidity) || 0n);
        let uids: number[];
        if (cv === validity && cu) {
          uids = ((await c.search({ uid: `${Number(cu) + 1}:*` }, { uid: true })) || []).filter((u) => u > Number(cu));
        } else {
          uids = (await c.search({ since: new Date(Date.now() - 2 * 3600_000) }, { uid: true })) || [];
        }
        // Oldest first, at most 50 per poll; the cursor only moves past what was
        // actually processed, so a busy inbox catches up over a few polls.
        const batch = uids.sort((a, b) => a - b).slice(0, 50);
        const last = Math.max(Number(cv === validity ? cu ?? 0 : 0), ...batch, 0);
        return { validity, uids: batch, last };
      } finally {
        lock.release();
      }
    });
    const messages: MailMessage[] = [];
    for (const uid of ids.uids) messages.push(await this.read(`${this.acct.inbox}/${ids.validity}/${uid}`));
    return { messages, cursor: `${ids.validity}:${ids.last}` };
  }
}
