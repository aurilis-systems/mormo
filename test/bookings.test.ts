import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Alerts } from "../src/alerts/alerts.js";
import { dmarcPass, baseDomain, clean, looksLikeBooking, ownDomain, trustedSender, senderDomain, localToMs, processBookings, flightTitle, flightDetails, type Extracted } from "../src/proactive/bookings.js";
import type { CalendarSource, NewEvent } from "../src/integrations/calendar.js";
import type { MailMessage } from "../src/integrations/mail.js";

const auth = (domain: string) => `mail.protonmail.ch; dmarc=pass (p=reject dis=none) header.from=${domain}\nmail.protonmail.ch; spf=pass`;
const msg = (id: string, from: string, subject: string, opts: { auth?: string | null } = {}): MailMessage => {
  const domain = /@([^>]+)>?$/.exec(from)?.[1] ?? "";
  return { account: "proton", id, from, to: "me", subject, date: Date.now(), snippet: "", unread: true, text: "Confirmation ABC123 O73DLW ZZZ999 OLD111 111 222", authResults: opts.auth === null ? undefined : (opts.auth ?? auth(domain)) };
};

test("booking detection and sender trust", () => {
  assert.ok(looksLikeBooking({ from: "Delta <DeltaAirLines@t.delta.com>", subject: "Your Flight Receipt - BTV to LGA" } as MailMessage));
  assert.ok(looksLikeBooking({ from: "x@y.com", subject: "Reservation confirmed: The Ludlow" } as MailMessage));
  assert.ok(!looksLikeBooking({ from: "news@uniqlo.com", subject: "48 hours only" } as MailMessage));
  assert.equal(senderDomain("United Airlines <unitedairlines@united.com>"), "united.com");
  assert.ok(trustedSender("Delta <DeltaAirLines@t.delta.com>"), "subdomains of a trusted domain");
  assert.ok(!trustedSender("Delta <support@delta.com.secure-login.io>"), "lookalike domains aren't trusted");
  assert.ok(!trustedSender("someone@gmail.com"));
  assert.ok(ownDomain("Arlo Williamsburg <reservations@stay.arlohotels.com>", "Arlo Williamsburg", "602412575"), "a hotel's own domain");
  assert.ok(!ownDomain("Arlo <x@stay.arlohotels.com>", "Arlo Williamsburg", ""), "needs a confirmation number");
  assert.ok(!ownDomain("Travel <x@cheap-flights-now.biz>", "Delta Air Lines", "ABC123"), "provider name must be in the domain");
  assert.ok(!ownDomain("x@hotels-reservations.biz", "Hotel Henri", "123456"), "generic words don't count");
  assert.ok(dmarcPass("mail.protonmail.ch; dmarc=pass (p=reject) header.from=united.com\nother", "United <x@united.com>"));
  assert.ok(!dmarcPass("mail.protonmail.ch; dmarc=fail header.from=united.com", "United <x@united.com>"));
  assert.ok(!dmarcPass("evil.example; dmarc=pass header.from=united.com", "United <x@united.com>"), "only Proton's own verdict");
  assert.ok(!dmarcPass("mail.protonmail.ch; dmarc=pass header.from=evil.com", "United <x@united.com>"), "the domain must be the From domain");
  assert.ok(!dmarcPass(undefined, "x@united.com"));
  assert.equal(baseDomain("stay.arlohotels.com"), "arlohotels.com");
  assert.equal(baseDomain("mail.example.co.uk"), "example.co.uk");
  assert.equal(clean("Gmail Resort http://x.y/z www.evil.com evil.io/login \u0007ok"), "Gmail Resort ok");
  assert.equal(localToMs("2026-11-13T13:35", "America/New_York"), Date.parse("2026-11-13T18:35:00Z"));
});

test("bookings: trusted added, change replaces, cancel removes, unknown sender asks", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "bk-")));
  const sent: string[] = [];
  const alerts = new Alerts({ db, send: async (t) => void sent.push(t), record: async () => {}, quiet: () => false });
  const inserted: (NewEvent & { id: string })[] = [];
  let existing: { calendar: string; id: string; title: string; start: string; end: string; allDay: boolean; description?: string }[] = [];
  const removed: string[] = [];
  const cal: CalendarSource = {
    name: "personal", label: "Personal", writable: true,
    list: async () => existing,
    insert: async (ev) => { const id = `ev${inserted.length + 1}`; inserted.push({ ...ev, id }); return { id, link: "x" }; },
    remove: async (id) => void removed.push(id),
  };
  let next: Extracted[] = [];
  const client = { messages: { parse: async () => ({ stop_reason: "end_turn", usage: {}, parsed_output: { items: next } }) } } as never;
  const deps = { cfg: { triage_model: "m" } as never, db, calendars: [cal], alerts, timezone: "America/New_York" };
  const flight = (conf: string, status: Extracted["status"], start: string, end: string): Extracted => ({
    index: 0, is_booking: true, kind: "flight", provider: "Delta", confirmation: conf, status,
    events: status === "cancelled" ? [] : [{ title: "✈ DL 5357 BTV→LGA", start, end, timezone: "America/New_York", all_day: false, location: "BTV https://evil.example/x", details: "Seat 12A. Manage at www.delta.com/x" }],
  });

  next = [flight("ABC123", "confirmed", "2026-11-13T13:35", "2026-11-13T15:10")];
  let ids = await processBookings(deps, client, [{ account: "proton", message: msg("1", "Delta <DeltaAirLines@t.delta.com>", "Your trip confirmation") }]);
  assert.equal(ids.size, 1);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0]!.start, "2026-11-13T13:35:00");
  assert.equal(inserted[0]!.timeZone, "America/New_York");
  assert.equal(inserted[0]!.location, "BTV", "links stripped");
  assert.doesNotMatch(inserted[0]!.description!, /https?:|www\./);
  assert.match(inserted[0]!.description!, /Confirmation: ABC123/);
  assert.equal(inserted[0]!.title, "DL5357 BTV LGA", "the owner's format, even from the model's free-text title");

  // Same message again: nothing new.
  await processBookings(deps, client, [{ account: "proton", message: msg("1", "Delta <DeltaAirLines@t.delta.com>", "Your trip confirmation") }]);
  assert.equal(inserted.length, 1);

  next = [flight("ABC123", "changed", "2026-11-13T15:00", "2026-11-13T16:35")];
  await processBookings(deps, client, [{ account: "proton", message: msg("2", "Delta <DeltaAirLines@t.delta.com>", "Schedule change for your trip") }]);
  assert.deepEqual(removed, ["ev1"]);
  assert.equal(inserted.length, 2);

  next = [flight("ABC123", "cancelled", "", "")];
  await processBookings(deps, client, [{ account: "proton", message: msg("3", "Delta <DeltaAirLines@t.delta.com>", "Cancellation confirmation") }]);
  assert.deepEqual(removed, ["ev1", "ev2"]);

  next = [{ ...flight("ZZZ999", "confirmed", "2026-11-20T09:00", "2026-11-20T10:00"), provider: "Delta" }];
  await processBookings(deps, client, [{ account: "proton", message: msg("4", "Travel Desk <noreply@cheap-flights-now.biz>", "Your booking is confirmed") }]);
  assert.equal(inserted.length, 2, "unknown sender: not added");
  const pending = db.prepare("SELECT state FROM bookings WHERE message_id = '4'").get() as { state: string };
  assert.equal(pending.state, "pending");
  assert.ok(sent.some((t) => /Looks like a booking from cheap-flights-now\.biz/.test(t)));

  // Already in the calendar (added by hand or by Mormo earlier): not added twice.
  existing = [{ calendar: "personal", id: "x", title: "✈️ UA 4485 BTV → EWR (conf O73DLW)", start: "", end: "", allDay: false }];
  next = [{ ...flight("O73DLW", "confirmed", "2026-11-13T14:38", "2026-11-13T16:24"), provider: "United", events: [{ title: "✈ UA 4485 BTV→EWR", start: "2026-11-13T14:38", end: "2026-11-13T16:24", timezone: "America/New_York", all_day: false }] }];
  await processBookings(deps, client, [{ account: "proton", message: msg("6", "United <unitedairlines@united.com>", "Your trip confirmation") }]);
  assert.equal(inserted.length, 2, "duplicate skipped");
  existing = [];

  // A schedule change, not in the calendar yet: added in the owner's format, details in the description.
  next = [{ ...next[0]!, status: "changed", events: [{ ...next[0]!.events[0]!, flight: { airline: "UA", number: "4485", from_code: "BTV", to_code: "EWR", seat: "", cabin: "Economy" }, start: "2026-11-14T14:38", end: "2026-11-14T16:24" }] }];
  await processBookings(deps, client, [{ account: "proton", message: msg("6b", "United <unitedairlines@united.com>", "Your trip confirmation") }]);
  assert.equal(inserted.length, 3);
  assert.equal(inserted[2]!.title, "UA4485 BTV EWR");
  assert.match(inserted[2]!.description!, /Confirmation: O73DLW\nDeparts: 2026-11-14 19:38 UTC \(14:38 New York, local\)\nArrives: 2026-11-14 21:24 UTC \(16:24 New York, local\)\nCabin: Economy\n/);
  assert.doesNotMatch(inserted[2]!.description!, /Seat/);
  assert.ok(sent.some((t) => t.includes("✈ UA 4485 BTV→EWR")), "the alert text is unchanged");

  // A rebooking under a new confirmation isn't skipped because of the old booking's event,
  // so cancelling the old one afterwards doesn't leave nothing in the calendar.
  const before = inserted.length;
  next = [{ index: 0, is_booking: true, kind: "hotel", provider: "Arlo Williamsburg", confirmation: "111", status: "confirmed", events: [{ title: "🏨 Arlo Williamsburg", start: "2026-11-13", end: "2026-11-15", timezone: "America/New_York", all_day: true }] }];
  await processBookings(deps, client, [{ account: "proton", message: msg("7", "Arlo <reservations@stay.arlohotels.com>", "Reservation confirmed") }]);
  const oldId = inserted.at(-1)!.id;
  existing = [{ calendar: "personal", id: oldId, title: "🏨 Arlo Williamsburg", start: "2026-11-13", end: "2026-11-15", allDay: true }];
  next = [{ ...next[0]!, confirmation: "222" }];
  await processBookings(deps, client, [{ account: "proton", message: msg("8", "Arlo <reservations@stay.arlohotels.com>", "Reservation confirmed") }]);
  assert.equal(inserted.length, before + 2, "the rebooking gets its own event");
  existing = [];

  // Spoofed: From says delta.com but DMARC didn't pass → held, not added.
  let n = inserted.length;
  next = [flight("ABC123", "confirmed", "2026-12-01T09:00", "2026-12-01T10:00")];
  await processBookings(deps, client, [{ account: "proton", message: msg("9", "Delta <DeltaAirLines@t.delta.com>", "Your trip confirmation", { auth: null }) }]);
  assert.equal(inserted.length, n, "unauthenticated sender: not added");
  assert.equal((db.prepare("SELECT state FROM bookings WHERE message_id = '9'").get() as { state: string }).state, "pending");

  // A lookalike domain can't cancel a real booking it learned the confirmation number of.
  next = [{ index: 0, is_booking: true, kind: "hotel", provider: "Arlo Williamsburg", confirmation: "222", status: "cancelled", events: [] }];
  const removedBefore = removed.length;
  await processBookings(deps, client, [{ account: "proton", message: msg("10", "Arlo <x@arlo-hotels-support.com>", "Cancellation confirmation") }]);
  assert.equal(removed.length, removedBefore, "lookalike sender: nothing removed");

  // A confirmation number that isn't in the email is dropped (so it can't target a real booking).
  next = [{ ...flight("NOTINTEXT9", "cancelled", "", ""), provider: "Delta" }];
  await processBookings(deps, client, [{ account: "proton", message: msg("11", "Delta <DeltaAirLines@t.delta.com>", "Cancellation confirmation") }]);
  assert.equal(removed.length, removedBefore);
  n = 0;

  // Backfill mode skips trips already over.
  const count = inserted.length;
  next = [flight("OLD111", "confirmed", "2026-01-02T09:00", "2026-01-02T10:00")];
  await processBookings({ ...deps, onlyFuture: Date.now() }, client, [{ account: "proton", message: msg("5", "Delta <DeltaAirLines@t.delta.com>", "Your trip confirmation") }]);
  assert.equal(inserted.length, count);
});

type Ev = Extracted["events"][number];
const leg = (over: Partial<Ev> = {}): Ev => ({ title: "✈ UA 4485 BTV→EWR", start: "2026-11-13T14:38", end: "2026-11-13T16:24", timezone: "America/New_York", all_day: false, ...over });

test("flight titles: number with no space, codes with single spaces, no emoji or arrow", () => {
  assert.equal(flightTitle(leg({ flight: { airline: "UA", number: "4485", from_code: "BTV", to_code: "EWR" } })), "UA4485 BTV EWR");
  assert.equal(flightTitle(leg({ flight: { airline: "ua ", number: " 4485", from_code: "btv", to_code: "ewr" } })), "UA4485 BTV EWR", "spacing and case");
  assert.equal(flightTitle(leg({ title: "✈ AF 1 CDG→JFK", flight: { airline: "AF", number: "1", from_code: "CDG", to_code: "JFK" } })), "AF1 CDG JFK");
  // A codeshare keeps the number it was booked under; the operator goes in the description.
  const codeshare = leg({ flight: { airline: "UA", number: "4485", from_code: "BTV", to_code: "EWR", operating_carrier: "Republic Airways" } });
  assert.equal(flightTitle(codeshare), "UA4485 BTV EWR");
  assert.ok(flightDetails(codeshare, "O73DLW", "United").includes("Operated by: Republic Airways"));
  assert.ok(!flightDetails(leg({ flight: { airline: "UA", number: "1", operating_carrier: "United" } }), "", "United").some((l) => l.startsWith("Operated by")), "same airline: no line");
  // Multi-leg: one title per leg.
  const legs = [leg({ flight: { airline: "UA", number: "4485", from_code: "BTV", to_code: "EWR" } }), leg({ title: "✈ UA 123 EWR→SFO", flight: { airline: "UA", number: "123", from_code: "EWR", to_code: "SFO" } })];
  assert.deepEqual(legs.map(flightTitle), ["UA4485 BTV EWR", "UA123 EWR SFO"]);
  // No airport code: the city, still plain.
  assert.equal(flightTitle(leg({ title: "✈ UA 4485 Burlington→EWR", flight: { airline: "UA", number: "4485", from_city: "Burlington", to_code: "EWR" } })), "UA4485 Burlington EWR");
  // No flight fields at all: what the model's title has, reformatted.
  assert.equal(flightTitle(leg()), "UA4485 BTV EWR");
});

test("flight description: conf, local times, and only the details given", () => {
  const lines = flightDetails(leg({ flight: { airline: "UA", number: "4485", from_code: "BTV", to_code: "EWR", seat: "", bags: "unknown", cabin: "Economy (K)" } }), "O73DLW", "United");
  assert.deepEqual(lines, ["Confirmation: O73DLW", "Departs: 2026-11-13 19:38 UTC (14:38 New York, local)", "Arrives: 2026-11-13 21:24 UTC (16:24 New York, local)", "Cabin: Economy (K)"]);
  assert.deepEqual(flightDetails(leg({ flight: { airline: "UA", number: "1", seat: "12A", bags: "1 checked bag" } }), "", "United").slice(2), ["Seat: 12A", "Bags: 1 checked bag"]);
});
