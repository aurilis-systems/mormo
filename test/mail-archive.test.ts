import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { ImapAccount } from "../src/integrations/imap.js";
import { toolByName } from "../src/tools/index.js";
import type { Config, ImapAccountConfig } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";

const DAY = 86400_000;
const NOW = Date.parse("2026-11-13T12:00:00Z");

type Msg = { uid: number; from: string; subject: string; date: number; flagged?: boolean };

/** Just enough of an IMAP server (as imapflow presents it) to run ImapAccount's real search and MOVE code. */
class FakeImap {
  boxes = new Map<string, { validity: bigint; next: number; msgs: Map<number, Msg> }>();
  mailbox: { uidValidity: bigint } | null = null;
  private current = "";
  /** UIDs per MOVE command, in order. */
  moves: number[] = [];

  constructor(inbox: Omit<Msg, "uid">[]) {
    this.boxes.set("INBOX", { validity: 7n, next: inbox.length + 1, msgs: new Map(inbox.map((m, k) => [k + 1, { ...m, uid: k + 1 }])) });
    this.boxes.set("Archive", { validity: 9n, next: 1, msgs: new Map() });
  }
  box(name = this.current) {
    return this.boxes.get(name)!;
  }
  async getMailboxLock(name: string) {
    this.current = name;
    this.mailbox = { uidValidity: this.box().validity };
    return { release() {} };
  }
  async search(c: { before?: Date; flagged?: boolean }) {
    return [...this.box().msgs.values()]
      .filter((m) => (!c.before || m.date < +c.before) && (c.flagged === undefined || !!m.flagged === c.flagged))
      .map((m) => m.uid);
  }
  async *fetch(uids: number[]) {
    for (const u of uids) {
      const m = this.box().msgs.get(u);
      if (m) yield { uid: u, flags: new Set(m.flagged ? ["\\Flagged"] : []), envelope: { from: [{ name: "", address: m.from }], subject: m.subject, date: new Date(m.date) } };
    }
  }
  async messageMove(range: string, dest: string) {
    const src = this.box(), dst = this.box(dest);
    const uidMap = new Map<number, number>();
    const uids = range.split(",").map(Number);
    this.moves.push(uids.length);
    for (const u of uids) {
      const m = src.msgs.get(u);
      if (!m) continue;
      src.msgs.delete(u);
      const n = dst.next++;
      dst.msgs.set(n, { ...m, uid: n });
      uidMap.set(u, n);
    }
    return { uidValidity: dst.validity, uidMap };
  }
}

function setup(inbox: Omit<Msg, "uid">[]) {
  const home = mkdtempSync(join(tmpdir(), "mormo-archive-"));
  writeFileSync(join(home, "pw"), "x", { mode: 0o600 });
  const db = openDb(home);
  const cfg = { home, timezone: "America/New_York" } as unknown as Config;
  const acct = new ImapAccount(cfg, { name: "proton", label: "", user: "me@proton.me", password_file: "pw", inbox: "INBOX", archive_folder: "Archive", can_send: false, triage: true } as unknown as ImapAccountConfig);
  const imap = new FakeImap(inbox);
  (acct as unknown as { with: unknown }).with = (fn: (c: FakeImap) => unknown) => fn(imap);
  const ctx = {
    cfg, db, mail: new Map([["proton", acct]]), calendars: new Map(), now: () => NOW,
    pages: { publish: () => "https://mormo.example/p/1" },
    sendToOwner: async () => {},
  } as unknown as ToolCtx;
  return { db, ctx, imap };
}

function triage(db: ToolCtx["db"], id: string, importance: string, receivedAt: number, security = 0) {
  db.prepare(
    "INSERT INTO triage(account, message_id, received_at, sender, subject, importance, summary, created_at, security) VALUES('proton', ?, ?, 'Bank <alerts@bank.com>', ?, ?, 's', ?, ?)",
  ).run(id, receivedAt, `subject of ${id}`, importance, NOW, security);
}

/** 1203 messages from a year ago, plus a starred one, one from a kept sender, and two recent ones. */
function backlog(): Omit<Msg, "uid">[] {
  const old = Array.from({ length: 1203 }, (_, k) => ({
    from: k % 3 === 0 ? "news@shop.com" : k % 3 === 1 ? "deals@shop.com" : `person${k % 7}@mail.example`,
    subject: `old ${k}`,
    date: NOW - 365 * DAY + k * 60_000,
  }));
  return [
    ...old,
    { from: "news@shop.com", subject: "starred keeper", date: NOW - 400 * DAY, flagged: true },
    { from: "mum@family.example", subject: "from mum", date: NOW - 300 * DAY },
    { from: "news@shop.com", subject: "recent 1", date: NOW - 2 * DAY },
    { from: "boss@work.example", subject: "recent 2", date: NOW - 1 * DAY },
  ];
}

const bulk = toolByName.get("mail_archive_older_than")!;
const archive = toolByName.get("mail_archive")!;
const undo = toolByName.get("mail_undo_archive")!;

test("mail_archive_older_than: dry run counts, dates, top senders and flagged sample, and moves nothing", async () => {
  const { db, ctx, imap } = setup(backlog());
  triage(db, "INBOX/7/5", "urgent", NOW - 365 * DAY);
  triage(db, "INBOX/7/6", "junk", NOW - 365 * DAY);
  const input = bulk.input.parse({ account: "proton", days: 90, keep_senders: ["family.example"] });
  assert.equal(input.dry_run, true, "dry run is the default");
  assert.equal(await bulk.needsApproval!(input, ctx), false, "a dry run needs no approval");
  const r = (await bulk.run(input, ctx)) as Record<string, unknown> & { untrusted_content: string };
  assert.equal(r.would_archive, 1203);
  assert.equal(r.skipped_starred, 1);
  assert.equal(r.skipped_keep_senders, 1);
  assert.match(String(r.oldest), /2025/);
  assert.match(String(r.newest), /2025/);
  // Sender names and subjects are third-party text: wrapped.
  const inner = JSON.parse(r.untrusted_content.replace(/^<untrusted[^>]*>\n/, "").replace(/\n<\/untrusted>$/, ""));
  assert.deepEqual(inner.top_senders.slice(0, 2), [{ sender: "news@shop.com", count: 401 }, { sender: "deals@shop.com", count: 401 }].sort((a, b) => a.sender.localeCompare(b.sender)));
  assert.ok(inner.top_senders.length <= 20);
  assert.deepEqual(inner.flagged_important_sample.map((f: { subject: string }) => f.subject), ["old 4"]);
  assert.deepEqual(imap.moves, [], "nothing moved");
});

test("mail_archive_older_than: one approval with count and senders, chunked MOVE, one undo batch", async () => {
  const { db, ctx, imap } = setup(backlog());
  const input = bulk.input.parse({ account: "proton", days: 90, dry_run: false, keep_senders: ["mum@family.example"] });
  // Calling the real run without going through approval refuses.
  await assert.rejects(bulk.run({ ...input }, ctx), /approval/);
  assert.equal(await bulk.needsApproval!(input, ctx), true);
  const summary = (input as { __summary?: string }).__summary!;
  assert.match(summary, /Archive 1203 inbox messages from proton older than 90 days/);
  assert.match(summary, /- deals@shop\.com: 401/);
  assert.match(summary, /1 starred, 1 from kept senders/);
  assert.equal((input as { __cutoff?: number }).__cutoff, NOW - 90 * DAY);

  // Approved later: the pinned cutoff, not a fresh one, decides what moves.
  const later = { ...ctx, now: () => NOW + 200 * DAY } as ToolCtx;
  const r = (await bulk.run(input, later)) as { archived: number; undo_batch: number };
  assert.equal(r.archived, 1203);
  assert.deepEqual(imap.moves, [500, 500, 203], "server-side MOVE in chunks");
  const left = [...imap.box("INBOX").msgs.values()].map((m) => m.subject).sort();
  assert.deepEqual(left, ["from mum", "recent 1", "recent 2", "starred keeper"], "starred, kept and recent mail stays");
  assert.equal(imap.box("Archive").msgs.size, 1203, "moved, never deleted");
  const batches = db.prepare("SELECT batch, COUNT(*) AS n FROM mail_moves GROUP BY batch").all() as { batch: number; n: number }[];
  assert.deepEqual(batches.map((b) => b.n), [1203], "one undo batch");

  imap.moves = [];
  const u = (await undo.run(undo.input.parse({}), ctx)) as { restored: number };
  assert.equal(u.restored, 1203);
  assert.deepEqual(imap.moves, [500, 500, 203]);
  assert.equal(imap.box("INBOX").msgs.size, 1207);
  assert.equal(imap.box("Archive").msgs.size, 0);
});

test("mail_archive_older_than: keep_senders matches addresses and domains, case-insensitively", async () => {
  const { ctx, imap } = setup([
    { from: "a@bank.com", subject: "1", date: NOW - 100 * DAY },
    { from: "b@alerts.bank.com", subject: "2", date: NOW - 100 * DAY },
    { from: "c@notbank.com", subject: "3", date: NOW - 100 * DAY },
    { from: "Friend@Pal.example", subject: "4", date: NOW - 100 * DAY },
    { from: "other@pal.example", subject: "5", date: NOW - 100 * DAY },
  ]);
  const input = bulk.input.parse({ account: "proton", days: 30, dry_run: false, keep_senders: ["@Bank.com", "friend@pal.example"] });
  await bulk.needsApproval!(input, ctx);
  const r = (await bulk.run(input, ctx)) as { archived: number; skipped_keep_senders: number };
  assert.equal(r.archived, 2);
  assert.equal(r.skipped_keep_senders, 3);
  assert.deepEqual([...imap.box("Archive").msgs.values()].map((m) => m.subject).sort(), ["3", "5"]);
});

test("mail_archive_older_than: nothing old means no approval to ask for", async () => {
  const { ctx } = setup([{ from: "x@y.com", subject: "starred", date: NOW - 100 * DAY, flagged: true }]);
  await assert.rejects(bulk.needsApproval!(bulk.input.parse({ account: "proton", days: 30, dry_run: false }), ctx), /nothing to archive/);
});

test("mail_archive: importance older than 14 days doesn't need approval; recent importance and security still do", async () => {
  const { db, ctx } = setup([]);
  triage(db, "INBOX/7/1", "urgent", NOW - 30 * DAY);
  triage(db, "INBOX/7/2", "important", NOW - 15 * DAY);
  triage(db, "INBOX/7/3", "junk", NOW - 1 * DAY);
  triage(db, "INBOX/7/4", "important", NOW - 3 * DAY);
  triage(db, "INBOX/7/5", "normal", NOW - 90 * DAY, 1);
  triage(db, "INBOX/7/6", "urgent", NOW + 5 * DAY);
  const ask = (ids: string[]) => archive.needsApproval!({ account: "proton", ids }, ctx);

  assert.equal(await ask(["INBOX/7/1", "INBOX/7/2", "INBOX/7/3"]), false, "old important mail archives without approval");
  assert.equal(await ask(["INBOX/7/1", "INBOX/7/4"]), true, "a recent important one still asks");
  assert.equal(await ask(["INBOX/7/5"]), true, "security notices ask at any age");
  assert.equal(await ask(["INBOX/7/6"]), true, "a future date counts as recent");

  const msg = archive.confirm!({ account: "proton", ids: ["INBOX/7/1", "INBOX/7/4"] }, ctx);
  assert.match(msg, /1 of them look important/);
  assert.match(msg, /subject of INBOX\/7\/4/);
  assert.doesNotMatch(msg, /subject of INBOX\/7\/1/, "only what triggered the approval is listed");
});
