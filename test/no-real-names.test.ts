import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// The repo is public on GitHub, so real people's names and addresses stay out of every tracked
// file: they live in the database and config. The denylist is SHA-256 hashes of lowercase tokens,
// so this file doesn't spell out what it guards. Portal users' display names come from
// portal_users; tests and docs use placeholders (Owner, sam, alex@example.com).

const root = fileURLToPath(new URL("../", import.meta.url));

/** sha256 of each denied token; `inside` also matches it inside a longer token. */
const DENIED: { sha256: string; inside: boolean }[] = [
  // the owner's first and last name
  { sha256: "927a3aed189d610b2e151c4208913b3ed0cb38f6be613756819b1513c8924d7f", inside: true },
  { sha256: "c33a70fa15e84f4abd822a354855ddfacd6da0ca4bc016a7743646f1a7af1209", inside: false },
  // the portal user's first name (both forms) and last name
  { sha256: "7f0b629cbb9d794b3daf19fcd686a30a039b47395545394dadc0574744996a87", inside: false },
  { sha256: "a6b70a8a5074fc12ed70d61d05fffa30a5bec120ed140cf009b8a6302328360b", inside: true },
  { sha256: "74368262e5c5167d59b04c6b1cf97fdc112d1f75b91c9a58f6fd49eeb8f72942", inside: true },
  // the portal user's email address and its local part
  { sha256: "e6a170dff8ebd2e8d257209a1855f78ddb2ff1c8e8a189048ed67ec6c25d8702", inside: false },
  { sha256: "e4f5b49271a3c13253fa199da2af23d95aecb2bf8c96f9f64dd89f5c8716a1b6", inside: false },
];

/**
 * Files the builder can't edit (deploy/, scripts/, .github/ and the self-edit code are refused),
 * with a hit the owner fixes by hand. Once one is clean, the test below says to drop it here.
 */
const OWNER_FIXES = ["scripts/setup-relay.sh"];

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** The denied hashes found in a text: whole tokens, email addresses, and names inside tokens. */
function denied(text: string, list = DENIED): Set<string> {
  const lower = text.toLowerCase();
  const candidates = new Set<string>([...(lower.match(/[a-z0-9]+/g) ?? []), ...(lower.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g) ?? [])]);
  const whole = new Set(list.map((d) => d.sha256));
  const inside = new Set(list.filter((d) => d.inside).map((d) => d.sha256));
  // Lengths of the "inside" tokens aren't stored, so try every window up to the longest name.
  const found = new Set<string>();
  for (const c of candidates) {
    const h = sha(c);
    if (whole.has(h)) found.add(h);
    if (!inside.size || c.includes("@")) continue;
    for (let len = 4; len <= Math.min(c.length - 1, 16); len++)
      for (let i = 0; i + len <= c.length; i++) {
        const w = sha(c.slice(i, i + len));
        if (inside.has(w)) found.add(w);
      }
  }
  return found;
}

function trackedFiles(): string[] {
  try {
    return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  } catch {
    // No git (an exported tree): every file but dependencies and build output.
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === ".git" || name === "node_modules" || name === "dist") continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else out.push(relative(root, p));
      }
    };
    walk(root);
    return out;
  }
}

function hitsIn(file: string): Set<string> {
  const path = join(root, file);
  if (!existsSync(path) || !statSync(path).isFile()) return new Set();
  const buf = readFileSync(path);
  if (buf.includes(0)) return new Set(); // binary
  return denied(buf.toString("utf8"));
}

test("names: the scanner finds whole tokens, emails and names inside longer tokens", () => {
  // Placeholders stand in for the real list, which can't be spelled here.
  const list = [
    { sha256: sha("sam"), inside: false },
    { sha256: sha("rivera"), inside: true },
    { sha256: sha("sam.rivera@example.com"), inside: false },
  ];
  assert.equal(denied("Hi Sam, see you", list).size, 1);
  assert.equal(denied("samwise samples", list).size, 0, "whole-token names don't match inside words");
  assert.equal(denied("handle: SamRivera99", list).size, 1, "an inside name matches in a longer token");
  assert.equal(denied("write to Sam.Rivera@Example.com", list).size, 3, "the address, its first name and its last name");
  assert.equal(denied("nothing here", list).size, 0);
});

test("names: no tracked file holds the owner's or a portal user's real name or email", () => {
  const files = trackedFiles();
  assert.ok(files.length > 50, "the file list should cover the repo");
  const bad = files.filter((f) => !OWNER_FIXES.includes(f) && hitsIn(f).size > 0);
  assert.deepEqual(bad, [], "replace real names with placeholders (Owner, sam, alex@example.com), or read them from the database or config");
  for (const f of OWNER_FIXES) assert.ok(hitsIn(f).size > 0, `${f} is clean now: drop it from OWNER_FIXES`);
});
