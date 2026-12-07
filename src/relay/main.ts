import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ChatDb, normalizeHandle } from "./chatdb.js";
import { Sender } from "./send.js";
import { createRelayServer } from "./server.js";

// The iMessage relay, run on the Mac mini under launchd (see docs/imessage.md).
//   node dist/relay/main.js            serve
//   node dist/relay/main.js --doctor   check config and access; prints metadata only, never message text

interface RelayConfig {
  listen_host: string;
  listen_port: number;
  /** Tailnet addresses allowed to connect: the host Mormo runs on. */
  allowed_peers: string[];
  owner_handles: string[];
  mormo_handles?: string[];
  token_file?: string;
  chat_db?: string;
}

const dir = process.env.MORMO_RELAY_HOME ?? join(homedir(), ".mormo-relay");
const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));

function isTailnetOrLoopback(h: string): boolean {
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(h);
  return h === "127.0.0.1" || (!!m && Number(m[1]) >= 64 && Number(m[1]) <= 127);
}

function readToken(path: string): string {
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) throw new Error(`${path} is readable by others (mode ${mode.toString(8)}); chmod 600 it`);
  return readFileSync(path, "utf8").trim();
}

const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as RelayConfig;
if (!isTailnetOrLoopback(cfg.listen_host)) throw new Error("listen_host must be the Mac's tailnet address (100.x) or 127.0.0.1, never 0.0.0.0");
if (!cfg.allowed_peers?.length) throw new Error("allowed_peers must list the tailnet address of the host Mormo runs on");
const chatPath = cfg.chat_db ?? join(homedir(), "Library", "Messages", "chat.db");
const token = readToken(cfg.token_file ?? join(dir, "token"));

if (process.argv.includes("--doctor")) {
  const owner = cfg.owner_handles.map(normalizeHandle);
  console.log(`config ok: listening on ${cfg.listen_host}:${cfg.listen_port}, peers ${cfg.allowed_peers.join(", ")}, owner ${owner.join(", ")}`);
  let raw: DatabaseSync;
  try {
    raw = new DatabaseSync(chatPath, { readOnly: true });
  } catch (e) {
    console.log(`can't open ${chatPath}: ${String(e)}\nGive Full Disk Access to the node binary (System Settings → Privacy & Security).`);
    process.exit(1);
  }
  // The owner's recent messages to this Mac, metadata only: which service, chat type and receiving address.
  const rows = raw
    .prepare(
      `SELECT m.ROWID AS rowid, m.service, m.destination_caller_id AS dest, c.style, m.is_from_me AS mine
       FROM message m JOIN handle h ON h.ROWID = m.handle_id
       JOIN chat_message_join cmj ON cmj.message_id = m.ROWID JOIN chat c ON c.ROWID = cmj.chat_id
       WHERE lower(h.id) IN (${owner.map(() => "?").join(",")}) OR h.id IN (${owner.map(() => "?").join(",")})
       ORDER BY m.ROWID DESC LIMIT 8`,
    )
    .all(...owner, ...owner);
  console.log(rows.length ? "recent messages with the owner (newest first):" : "no messages with the owner's handles yet: send one from your phone and run this again.");
  for (const r of rows as Record<string, unknown>[])
    console.log(`  #${r.rowid} ${r.mine ? "out" : "in "} service=${r.service} chat=${r.style === 45 ? "1:1" : `group(${r.style})`} to=${r.dest ?? "?"}`);
  const chat = new ChatDb({ path: chatPath, ownerHandles: cfg.owner_handles, mormoHandles: cfg.mormo_handles });
  console.log(`messages that pass the relay's filter among the last 500: ${chat.since(Math.max(0, chat.head() - 500), 500).length}`);
  console.log(cfg.mormo_handles?.length ? `only accepting messages sent to ${cfg.mormo_handles.join(", ")}` : "tip: set mormo_handles to the to= value above to accept only messages sent to Mormo's Apple ID");
  process.exit(0);
}

const chat = new ChatDb({ path: chatPath, ownerHandles: cfg.owner_handles, mormoHandles: cfg.mormo_handles });
const sender = new Sender(normalizeHandle(cfg.owner_handles[0]!));
const server = createRelayServer({ chat, sender, token, allowedPeers: cfg.allowed_peers, log });
server.listen(cfg.listen_port, cfg.listen_host, () => log("relay: listening", { host: cfg.listen_host, port: cfg.listen_port, head: chat.head() }));
const stop = () => {
  server.close(() => process.exit(0));
  server.closeAllConnections(); // event streams never end on their own
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
