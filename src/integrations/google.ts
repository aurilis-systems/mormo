import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { OAuth2Client } from "google-auth-library";
import { gmail as gmailApi, type gmail_v1 } from "@googleapis/gmail";
import { calendar as calendarApi, type calendar_v3 } from "@googleapis/calendar";
import { type Config, type GoogleAccountConfig, readSecret, secretPath } from "../config.js";
import { buildRfc822, htmlToText, type AttachmentData, type AttachmentInfo, type Draft, type MailAccount, type MailMessage, type MailQuery, type MailSummary } from "./mail.js";
import type { CalendarEvent, CalendarSource, EventPatch, NewEvent } from "./calendar.js";

// Scopes are the narrowest that cover read, draft, send and calendar events.
// gmail.compose allows drafts and sending; it can't delete mail or change settings.
export const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.compose",
];
export const CALENDAR_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.readonly",
];

export function oauthClient(cfg: Config, acct: GoogleAccountConfig): OAuth2Client {
  const client = JSON.parse(readSecret(cfg, acct.client_file));
  const c = client.installed ?? client.web;
  const auth = new OAuth2Client({ clientId: c.client_id, clientSecret: c.client_secret });
  const tokens = JSON.parse(readSecret(cfg, acct.token_file));
  auth.setCredentials(tokens);
  auth.on("tokens", (t) => {
    // Persist a rotated refresh token if Google issues one. Never throw from an event handler.
    if (!t.refresh_token) return;
    try {
      const path = secretPath(cfg, acct.token_file);
      const cur = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify({ ...cur, refresh_token: t.refresh_token }), { mode: 0o600 });
      chmodSync(path, 0o600);
    } catch {
      /* the old refresh token keeps working; nothing to do */
    }
  });
  return auth;
}

function header(msg: gmail_v1.Schema$Message, name: string): string {
  return msg.payload?.headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? "";
}

function bodyText(part: gmail_v1.Schema$MessagePart | undefined): string {
  if (!part) return "";
  const decode = (d?: string | null) => (d ? Buffer.from(d, "base64url").toString("utf8") : "");
  if (part.mimeType === "text/plain" && part.body?.data) return decode(part.body.data);
  const parts = part.parts ?? [];
  const plain = parts.map(bodyText).find((t) => t.trim());
  if (plain) return plain;
  if (part.mimeType === "text/html" && part.body?.data) return htmlToText(decode(part.body.data));
  for (const p of parts) if (p.mimeType === "text/html" && p.body?.data) return htmlToText(decode(p.body.data));
  return "";
}

interface GmailAttachmentPart {
  filename: string;
  contentType: string;
  size: number;
  attachmentId?: string;
  data?: string;
}

/** Every part with a filename, depth-first, in a stable order. */
function attachmentParts(part: gmail_v1.Schema$MessagePart | undefined, out: GmailAttachmentPart[] = []): GmailAttachmentPart[] {
  if (!part) return out;
  if (part.filename && (part.body?.attachmentId || part.body?.data))
    out.push({
      filename: part.filename,
      contentType: part.mimeType ?? "application/octet-stream",
      size: part.body?.size ?? 0,
      attachmentId: part.body?.attachmentId ?? undefined,
      data: part.body?.data ?? undefined,
    });
  for (const p of part.parts ?? []) attachmentParts(p, out);
  return out;
}

export class GmailAccount implements MailAccount {
  readonly kind = "gmail" as const;
  readonly canSend = true;
  readonly name: string;
  readonly label: string;
  readonly triage: boolean;
  private api: gmail_v1.Gmail;
  private me: string | undefined;

  constructor(acct: GoogleAccountConfig, auth: OAuth2Client) {
    this.name = acct.name;
    this.label = acct.label || acct.name;
    this.triage = acct.triage;
    this.api = gmailApi({ version: "v1", auth });
  }

  private async address(): Promise<string> {
    if (!this.me) this.me = (await this.api.users.getProfile({ userId: "me" })).data.emailAddress ?? "";
    return this.me;
  }

  private summary(m: gmail_v1.Schema$Message): MailSummary {
    return {
      account: this.name,
      id: m.id!,
      from: header(m, "From"),
      to: header(m, "To"),
      subject: header(m, "Subject"),
      date: Number(m.internalDate ?? 0),
      snippet: m.snippet ?? "",
      unread: (m.labelIds ?? []).includes("UNREAD"),
    };
  }

  async search(q: MailQuery): Promise<MailSummary[]> {
    const parts: string[] = [];
    if (q.text) parts.push(q.text);
    if (q.from) parts.push(`from:(${q.from.replace(/[()]/g, "")})`);
    if (q.sinceDays) parts.push(`newer_than:${Math.max(1, Math.round(q.sinceDays))}d`);
    if (q.unreadOnly) parts.push("is:unread");
    const list = await this.api.users.messages.list({ userId: "me", q: parts.join(" "), maxResults: q.max });
    const ids = (list.data.messages ?? []).map((m) => m.id!);
    const out = await Promise.all(
      ids.map((id) =>
        this.api.users.messages.get({
          userId: "me",
          id,
          format: "metadata",
          metadataHeaders: ["From", "To", "Subject", "Date"],
        }),
      ),
    );
    return out.map((r) => this.summary(r.data));
  }

  async read(id: string): Promise<MailMessage> {
    const m = (await this.api.users.messages.get({ userId: "me", id, format: "full" })).data;
    return {
      ...this.summary(m),
      text: bodyText(m.payload),
      attachments: attachmentParts(m.payload).map(
        (a, index): AttachmentInfo => ({ index, filename: a.filename, contentType: a.contentType, size: a.size }),
      ),
      messageId: header(m, "Message-ID"),
      references: header(m, "References"),
      threadId: m.threadId ?? undefined,
    };
  }

  async attachment(id: string, index: number): Promise<AttachmentData> {
    const m = (await this.api.users.messages.get({ userId: "me", id, format: "full" })).data;
    const a = attachmentParts(m.payload)[index];
    if (!a) throw new Error(`message has no attachment #${index}`);
    let b64 = a.data;
    if (!b64 && a.attachmentId)
      b64 = (await this.api.users.messages.attachments.get({ userId: "me", messageId: id, id: a.attachmentId })).data.data ?? undefined;
    if (!b64) throw new Error("attachment has no content");
    return { filename: a.filename, contentType: a.contentType, data: Buffer.from(b64, "base64url") };
  }

  private async raw(d: Draft): Promise<{ raw: string; threadId?: string }> {
    let inReplyTo: string | undefined, references: string | undefined, threadId: string | undefined;
    if (d.replyToId) {
      const orig = await this.read(d.replyToId);
      inReplyTo = orig.messageId;
      references = orig.references;
      threadId = orig.threadId;
    }
    const msg = buildRfc822({ from: await this.address(), to: d.to, cc: d.cc, subject: d.subject, body: d.body, inReplyTo, references });
    return { raw: Buffer.from(msg).toString("base64url"), threadId };
  }

  async draft(d: Draft): Promise<string> {
    const { raw, threadId } = await this.raw(d);
    const r = await this.api.users.drafts.create({ userId: "me", requestBody: { message: { raw, threadId } } });
    return r.data.id ?? "";
  }

  async send(d: Draft): Promise<string> {
    const { raw, threadId } = await this.raw(d);
    const r = await this.api.users.messages.send({ userId: "me", requestBody: { raw, threadId } });
    return r.data.id ?? "";
  }

  async fetchNew(cursor: string | undefined): Promise<{ messages: MailMessage[]; cursor: string }> {
    const since = cursor ? Number(cursor) : Date.now() - 2 * 3600_000;
    // Gmail's after: has one-second resolution; overlap a minute and let mail_seen dedupe.
    const after = Math.floor((since - 60_000) / 1000);
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const list = await this.api.users.messages.list({ userId: "me", q: `in:inbox after:${after}`, maxResults: 100, pageToken });
      ids.push(...(list.data.messages ?? []).map((m) => m.id!));
      pageToken = list.data.nextPageToken ?? undefined;
    } while (pageToken && ids.length < 300);
    const msgs: MailMessage[] = [];
    for (let i = 0; i < ids.length; i += 10) msgs.push(...(await Promise.all(ids.slice(i, i + 10).map((id) => this.read(id)))));
    const newest = msgs.reduce((a, m) => Math.max(a, m.date), since);
    return { messages: msgs.filter((m) => m.date > since - 60_000), cursor: String(newest) };
  }
}

export class GoogleCalendar implements CalendarSource {
  readonly writable = true;
  readonly name: string;
  readonly label: string;
  private api: calendar_v3.Calendar;
  private calendarId: string;

  constructor(acct: GoogleAccountConfig, auth: OAuth2Client) {
    this.name = acct.name;
    this.label = acct.label || acct.name;
    this.calendarId = acct.calendar_id;
    this.api = calendarApi({ version: "v3", auth });
  }

  async list(from: Date, to: Date): Promise<CalendarEvent[]> {
    const r = await this.api.events.list({
      calendarId: this.calendarId,
      timeMin: from.toISOString(),
      timeMax: to.toISOString(),
      singleEvents: true,
      orderBy: "startTime",
      maxResults: 250,
    });
    return (r.data.items ?? []).filter((e) => e.status !== "cancelled").map((e) => this.toEvent(e));
  }

  private toEvent(e: calendar_v3.Schema$Event): CalendarEvent {
    return {
      calendar: this.name,
      id: e.id ?? "",
      title: e.summary ?? "(no title)",
      start: e.start?.dateTime ?? e.start?.date ?? "",
      end: e.end?.dateTime ?? e.end?.date ?? "",
      allDay: !e.start?.dateTime,
      location: e.location ?? undefined,
      attendees: (e.attendees ?? []).map((a) => `${a.email}${a.responseStatus ? ` (${a.responseStatus})` : ""}`),
      myStatus: e.attendees?.find((a) => a.self)?.responseStatus ?? undefined,
      link: e.hangoutLink ?? e.htmlLink ?? undefined,
      description: e.description ?? undefined,
    };
  }

  async get(id: string): Promise<CalendarEvent | undefined> {
    try {
      const r = await this.api.events.get({ calendarId: this.calendarId, eventId: id });
      return r.data.status === "cancelled" ? undefined : this.toEvent(r.data);
    } catch (e) {
      const code = (e as { code?: number }).code;
      if (code === 404 || code === 410) return undefined;
      throw e;
    }
  }

  async update(id: string, patch: EventPatch, notify: boolean): Promise<string> {
    // A date-only value makes that end all-day; the other kind is cleared, or Google keeps both.
    const when = (v: string) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? { date: v, dateTime: null } : { dateTime: v, date: null });
    // patch, not update: fields left out of the body keep their values in Google.
    const r = await this.api.events.patch({
      calendarId: this.calendarId,
      eventId: id,
      sendUpdates: notify ? "all" : "none",
      requestBody: {
        ...(patch.title !== undefined ? { summary: patch.title } : {}),
        ...(patch.location !== undefined ? { location: patch.location } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.start !== undefined ? { start: when(patch.start) } : {}),
        ...(patch.end !== undefined ? { end: when(patch.end) } : {}),
      },
    });
    return r.data.htmlLink ?? r.data.id ?? id;
  }

  async create(ev: NewEvent): Promise<string> {
    return (await this.insert(ev)).link;
  }

  async insert(ev: NewEvent): Promise<{ id: string; link: string }> {
    const when = (v: string) => (ev.allDay ? { date: v.slice(0, 10) } : { dateTime: v, timeZone: ev.timeZone });
    const r = await this.api.events.insert({
      calendarId: this.calendarId,
      sendUpdates: ev.attendees?.length ? "all" : "none",
      requestBody: {
        summary: ev.title,
        description: ev.description,
        location: ev.location,
        start: when(ev.start),
        end: when(ev.end),
        attendees: ev.attendees?.map((email) => ({ email })),
      },
    });
    return { id: r.data.id ?? "", link: r.data.htmlLink ?? r.data.id ?? "" };
  }

  async remove(id: string, notify = false): Promise<void> {
    await this.api.events.delete({ calendarId: this.calendarId, eventId: id, sendUpdates: notify ? "all" : "none" });
  }
}
