import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// chat/deploy/install.sh, the one command that installs the chat app on the host: it parses, its
// dry-run changes nothing and says what it would do, it refuses a host name that isn't one, its
// paths agree with chat-app.service, and the doc's quick start points at it.

const root = fileURLToPath(new URL("../", import.meta.url));
const script = `${root}chat/deploy/install.sh`;
const src = readFileSync(script, "utf8");
const unit = readFileSync(`${root}chat/deploy/chat-app.service`, "utf8");
const doc = readFileSync(`${root}docs/chat-app-run.md`, "utf8");

const bash = (...args: string[]) =>
  spawnSync("bash", [script, ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });

test("install.sh is strict bash and parses", () => {
  assert.match(src, /^#!\/usr\/bin\/env bash\n/);
  assert.match(src, /^set -euo pipefail$/m);
  const r = spawnSync("bash", ["-n", script], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

test("--dry-run changes nothing and prints the plan, the firewall step and Mormo's lines", () => {
  const r = bash("--dry-run");
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /domain: chat\.butterbooties\.online/);
  assert.match(r.stdout, /dry-run: nothing was changed/);
  // Every change goes through run(), which only prints in dry-run.
  assert.match(r.stdout, /\[dry-run\] systemctl enable chat-app\.service/);
  assert.match(r.stdout, /\[chat\]\n\s+public_url = "https:\/\/chat\.butterbooties\.online"/);
  assert.match(r.stdout, /sudo systemctl restart mormo/);
  assert.match(r.stdout, /abort @notcloudflare/);
  assert.match(r.stdout, /sudo ufw allow 443\/tcp/);
});

test("--domain sets the origin; anything but a plain host name is refused", () => {
  const r = bash("--dry-run", "--domain", "chat.example.net");
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /public_url = "https:\/\/chat\.example\.net"/);
  for (const bad of ["x;rm -rf /", "Chat.Example.org", "chat/example.org", "-x", "localhost", "a.b/c"]) {
    const b = bash("--dry-run", "--domain", bad);
    assert.equal(b.status, 2, bad);
    assert.match(b.stderr, /not a host name/);
  }
  assert.equal(bash("--bogus").status, 2);
});

test("every change is behind run() or a dry-run check", () => {
  // Commands that change the system must not appear bare at the start of a line (outside the
  // printed instructions, which are heredocs).
  const code = src.replace(/<<'?EOF'?\n[\s\S]*?\nEOF\n/g, "");
  assert.ok(code.length < src.length);
  for (const cmd of ["install ", "cp -R", "rm -rf", "mv ", "useradd", "groupadd", "usermod", "chown", "chmod", "systemctl (enable|start|restart|reload|daemon-reload)"]) {
    assert.doesNotMatch(code, new RegExp(`^\\s*(sudo )?${cmd}`, "m"), cmd);
  }
  // The two direct writes (appending the import line, restoring Caddy's files) are guarded.
  assert.match(src, /if ! dry; then\n\s+\[\[ -e "\$CADDYFILE\.before-chat-app" \]\]/);
});

test("the script's paths agree with chat-app.service", () => {
  assert.match(unit, /^WorkingDirectory=\/opt\/chat-app$/m);
  assert.match(unit, /^ExecStart=\/opt\/node\/bin\/node \/opt\/chat-app\/src\/main\.ts$/m);
  assert.match(unit, /^RuntimeDirectory=chat$/m);
  assert.match(unit, /^Group=chat-admin$/m);
  assert.match(src, /^APP_DIR=\/opt\/chat-app$/m);
  assert.match(src, /^NODE=\/opt\/node\/bin\/node$/m);
  assert.match(src, /^SOCKET=\/run\/chat\/admin\.sock$/m);
  // The app's code stays out of Mormo's tree, which the unit hides from it.
  assert.match(unit, /InaccessiblePaths=.*-\/opt\/mormo/);
  // The Caddy site is the repo's block with the placeholder replaced, in its own file.
  assert.match(readFileSync(`${root}chat/deploy/Caddyfile.chat`, "utf8"), /^chat\.example\.org \{$/m);
  assert.match(src, /^SITE_FILE=\/etc\/caddy\/chat-app\.caddy$/m);
});

test("it never edits rpcgate's site, the firewall or Mormo's config", () => {
  assert.doesNotMatch(src, /^\s*ufw (allow|delete|deny)/m);
  assert.doesNotMatch(src, />>?\s*"?\$MORMO_CONFIG/);
  // The only writes to the main Caddyfile: the one import line, and putting the saved copy back.
  assert.equal((src.match(/>>?\s*"\$CADDYFILE"/g) ?? []).length, 1);
  assert.equal((src.match(/^\s*cp "\$WORK\/Caddyfile\.before" "\$CADDYFILE"$/gm) ?? []).length, 1);
});

test("docs/chat-app-run.md starts with a quick start using the script", () => {
  const top = doc.slice(0, doc.indexOf("## What this build has"));
  assert.match(top, /## Quick start/);
  assert.match(top, /sudo bash chat\/deploy\/install\.sh/);
  assert.match(top, /--dry-run/);
  assert.match(top, /scp -r chat "\$MORMO_HOST":/);
  assert.match(top, /git clone/);
});
