// Gives a change its version, in the same commit: node release.mjs <version before> <title>
// Run by the builder for every self-edit and every app that has versions, and by scripts/release.sh by hand. What's under "Unreleased" in
// CHANGELOG.md becomes the new version's section. A change the owner would notice makes a minor; fixes and
// internal work make a patch. package.json and the lockfile get the number. Prints it.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const [before, title] = process.argv.slice(2);
const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(before ?? "");
if (!m || !title) throw new Error("usage: release.mjs <version before> <title>");

const log = readFileSync("CHANGELOG.md", "utf8");
const at = /^## Unreleased[ \t]*$/m.exec(log);
if (!at) throw new Error('CHANGELOG.md has no "## Unreleased" heading');
const from = at.index + at[0].length;
const next = log.slice(from).search(/^## /m);
const to = next < 0 ? log.length : from + next;
const notes = log.slice(from, to).trim();

const [major, minor, patch] = m.slice(1).map(Number);
const version = /^### (Added|Changed|Deprecated|Removed)\b/m.test(notes) ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
const section = notes || `### Internal\n\n- ${title.replace(/\s+/g, " ").trim()}`;
writeFileSync("CHANGELOG.md", `${log.slice(0, from)}\n\n## ${version} (${new Date().toISOString().slice(0, 10)})\n\n${section}\n\n${log.slice(to)}`.trimEnd() + "\n");

// By text, so nothing else in them moves. The lockfile has it twice: at the top, and in its first entry.
// An app with no package.json keeps its version in a file called VERSION.
const own = existsSync("package.json") || !existsSync("VERSION") ? [["package.json", [/^( {2}"version": ")[^"]*/m]], ["package-lock.json", [/^( {2}"version": ")[^"]*/m, /^( {6}"version": ")[^"]*/m]]] : [["VERSION", [/^()\S*/]]];
for (const [file, places] of own) {
  if (file === "package-lock.json" && !existsSync(file)) continue;
  let s = readFileSync(file, "utf8");
  for (const re of places) {
    if (!re.test(s)) throw new Error(`${file} has no version`);
    s = s.replace(re, `$1${version}`);
  }
  writeFileSync(file, s);
}
console.log(version);
