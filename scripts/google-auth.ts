// Get a Google refresh token for one account. Run on a machine with a browser:
//   npm run auth:google -- <oauth-client.json> <token-out.json> [--calendar-only]
// then copy the token file to the host's /var/lib/mormo/secrets/ (mode 600).
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { OAuth2Client } from "google-auth-library";
import { CALENDAR_SCOPES, GMAIL_SCOPES } from "../src/integrations/google.js";

const args = process.argv.slice(2);
const calendarOnly = args.includes("--calendar-only");
const [clientFile, outFile] = args.filter((a) => !a.startsWith("--"));
const scopes = calendarOnly ? CALENDAR_SCOPES : [...GMAIL_SCOPES, ...CALENDAR_SCOPES];
if (!clientFile || !outFile) {
  console.error("usage: npm run auth:google -- <oauth-client.json> <token-out.json> [--calendar-only]");
  process.exit(1);
}
const c = JSON.parse(readFileSync(clientFile, "utf8"));
const { client_id, client_secret } = c.installed ?? c.web;

const server = createServer();
server.listen(0, "127.0.0.1", () => {
  const port = (server.address() as { port: number }).port;
  const redirectUri = `http://127.0.0.1:${port}`;
  const auth = new OAuth2Client({ clientId: client_id, clientSecret: client_secret, redirectUri });
  const url = auth.generateAuthUrl({ access_type: "offline", prompt: "consent", scope: scopes });
  server.on("request", async (req, res) => {
    const code = new URL(req.url ?? "/", redirectUri).searchParams.get("code");
    if (!code) return res.writeHead(400).end("no code");
    const { tokens } = await auth.getToken(code);
    if (!tokens.refresh_token) {
      res.end("No refresh token returned. Remove Mormo's access at myaccount.google.com/permissions and retry.");
      process.exit(1);
    }
    writeFileSync(outFile, JSON.stringify({ refresh_token: tokens.refresh_token, scope: tokens.scope }), { mode: 0o600 });
    res.end("Done. You can close this tab.");
    console.log(`wrote ${outFile}`);
    server.close();
    process.exit(0);
  });
  console.log(`Opening browser. If it doesn't open, visit:\n${url}`);
  execFile(process.platform === "darwin" ? "open" : "xdg-open", [url], () => {});
});
