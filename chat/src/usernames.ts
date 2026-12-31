// Username rules (docs/plans/chat-app-plan.md section 6). Plain ASCII only, checked before lowercasing:
// toLowerCase maps some non-ASCII letters to ASCII (the Kelvin sign K becomes k), so lowercasing
// first would let a look-alike through.

const ASCII = /^[A-Za-z0-9_]{3,20}$/;

/** Never available to an invitee: names that could pass for the operator or the system. */
export const RESERVED: ReadonlySet<string> = new Set([
  "admin",
  "administrator",
  "owner",
  "operator",
  "root",
  "system",
  "support",
  "help",
  "security",
  "abuse",
  "mod",
  "moderator",
  "staff",
  "official",
  "mormo",
  "chat",
  "api",
  "www",
  "null",
  "undefined",
  "everyone",
  "here",
]);

export type UsernameCheck = { ok: true; name: string } | { ok: false; reason: "format" | "reserved" };

/** Normalize an invitee's choice: 3 to 20 of a-z, 0-9 and _, any case in, lowercase out. */
export function checkUsername(raw: unknown): UsernameCheck {
  if (typeof raw !== "string" || !ASCII.test(raw)) return { ok: false, reason: "format" };
  const name = raw.toLowerCase();
  if (RESERVED.has(name)) return { ok: false, reason: "reserved" };
  return { ok: true, name };
}
