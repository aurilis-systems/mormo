import { loadConfig } from "./config.js";
import { audit, openDb } from "./db.js";
import { AppAuth } from "./app.js";
import { Passkeys } from "./bot/passkey.js";

// Print a one-time, 15-minute link to register a passkey for the app, from a shell on the server
// as the mormo user:
//   node dist/app-link.js
// The way in on a new install, and when every passkey is lost. In the chat, app_passkey_link does
// the same after an approval; here, being able to read Mormo's database is the proof: whoever can
// already has everything the app shows. The link still opens only on the private network.

try {
  const cfg = loadConfig();
  if (!cfg.pages.base_url.startsWith("https://")) throw new Error("passkeys need HTTPS: set [pages] base_url to the app's https address first (docs/setup.md)");
  const db = openDb(cfg.home);
  const auth = new AppAuth(db, new Passkeys(db, new URL(cfg.pages.base_url).origin), cfg.pages.base_url);
  const link = auth.enrollLink();
  audit(db, "app.enroll_link", { from: "server" });
  process.stdout.write(`${link}\n`);
  process.stderr.write("Open it on the device you want to sign in with, on your private network. It works once, within 15 minutes.\n");
} catch (e) {
  process.stderr.write(`No link: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
}
