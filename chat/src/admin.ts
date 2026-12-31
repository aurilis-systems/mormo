import { createServer, type Server } from "node:net";
import { chmodSync, existsSync, lstatSync, unlinkSync } from "node:fs";
import { log } from "./log.ts";
import type { Queue } from "./queue.ts";
import type { Store } from "./store.ts";

// The admin socket Mormo calls (docs/plans/chat-app-plan.md section 8): a Unix socket, mode 0660,
// group chat-admin, one JSON request per line, one JSON reply per line. Who may call is decided
// by file permission, not a shared secret, so Mormo holds none of the chat app's keys. Mormo asks
// the owner to approve every command before its code sends it.
//
// The commands are deliberately few: mint an invite, revoke one, list accounts and invites, ban.
// None returns a message, a key or anything from the queue; there's nothing readable to return.

const MAX_LINE = 4096;

export type AdminReply = Record<string, unknown>;

export function handleAdmin(line: string, store: Store, queue: Queue): AdminReply {
  let req: { cmd?: unknown; id?: unknown; username?: unknown };
  try {
    req = JSON.parse(line) as typeof req;
  } catch {
    return { error: "bad request" };
  }
  switch (req.cmd) {
    case "invite": {
      const i = store.mintInvite();
      log("admin", "invite");
      return { token: i.token, id: i.id, expires_at: i.expiresAt };
    }
    case "revoke": {
      log("admin", "revoke");
      return { revoked: typeof req.id === "string" && store.revokeInvite(req.id) };
    }
    case "list": {
      log("admin", "list");
      return { accounts: store.accounts(), invites: store.invites() };
    }
    case "ban": {
      const r = store.ban(req.username);
      const messages = r ? queue.dropAccount(r.id) : 0;
      log("admin", "ban");
      return r ? { banned: true, sessions: r.sessions, messages } : { banned: false, error: "no such account" };
    }
    default:
      log("admin", "unknown_command");
      return { error: "unknown command" };
  }
}

export function startAdmin(path: string, store: Store, queue: Queue): Server {
  // A socket left by a crash would make listen fail; anything else at the path is refused.
  if (existsSync(path)) {
    if (!lstatSync(path).isSocket()) throw new Error("the admin socket path exists and isn't a socket");
    unlinkSync(path);
  }
  const server = createServer((sock) => {
    let buf = "";
    sock.setEncoding("utf8");
    sock.setTimeout(10_000, () => sock.destroy());
    sock.on("error", () => sock.destroy());
    sock.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_LINE) return sock.destroy();
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let reply: AdminReply;
        try {
          reply = handleAdmin(line, store, queue);
        } catch {
          log("error", "admin_socket");
          reply = { error: "internal error" };
        }
        sock.write(JSON.stringify(reply) + "\n");
      }
    });
  });
  server.listen(path, () => chmodSync(path, 0o660));
  return server;
}
