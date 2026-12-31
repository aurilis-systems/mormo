import { connect } from "node:net";

// Mormo's side of the chat app's admin socket (chat/src/admin.ts, docs/plans/chat-app-plan.md). The
// chat app is a separate service with its own user and database; Mormo reaches it only through
// this Unix socket, by file permission (Mormo's user is in group chat-admin), with no shared
// secret. Every command goes through a tool that needs the owner's approval first
// (src/tools/chat.ts), and an invite's token goes straight to the owner, never to the model.

const TIMEOUT_MS = 5000;
const MAX_REPLY = 1024 * 1024;

export interface ChatInvite {
  /** The link to forward: the token is in the fragment, so no server or proxy log ever sees it. */
  link: string;
  /** The first 12 hex digits of the token's hash: enough to revoke it, useless to redeem it. */
  id: string;
  expiresAt: number;
}

export interface ChatAccount {
  username: string;
  status: string;
  created_day: string;
  last_seen_day: string | null;
}

export class ChatAdmin {
  readonly socketPath: string;
  readonly publicUrl: string;

  constructor(socketPath: string, publicUrl: string) {
    this.socketPath = socketPath;
    this.publicUrl = publicUrl.replace(/\/+$/, "");
  }

  /** One request, one reply line. */
  call(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const sock = connect(this.socketPath);
      let buf = "";
      const fail = (msg: string) => {
        sock.destroy();
        reject(new Error(msg));
      };
      sock.setEncoding("utf8");
      sock.setTimeout(TIMEOUT_MS, () => fail("the chat app didn't answer in time"));
      sock.on("error", (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT" || e.code === "ECONNREFUSED") fail(`the chat app isn't running (no admin socket at ${this.socketPath})`);
        else if (e.code === "EACCES") fail("Mormo's user can't reach the chat app's admin socket; it needs to be in group chat-admin (docs/chat-app-run.md)");
        else fail(`the chat app's admin socket failed (${e.code ?? "error"})`);
      });
      sock.on("data", (chunk: string) => {
        buf += chunk;
        if (buf.length > MAX_REPLY) return fail("the chat app's reply was too long");
        const nl = buf.indexOf("\n");
        if (nl === -1) return;
        sock.end();
        try {
          const r = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
          if (typeof r.error === "string" && !("banned" in r)) reject(new Error(`the chat app said: ${r.error}`));
          else resolve(r);
        } catch {
          reject(new Error("the chat app's reply wasn't JSON"));
        }
      });
      sock.on("connect", () => sock.write(JSON.stringify(req) + "\n"));
    });
  }

  async invite(): Promise<ChatInvite> {
    const r = await this.call({ cmd: "invite" });
    if (typeof r.token !== "string" || !/^[A-Za-z0-9_-]{20,100}$/.test(r.token)) throw new Error("the chat app returned no invite");
    return { link: `${this.publicUrl}/join#${r.token}`, id: String(r.id), expiresAt: Number(r.expires_at) };
  }

  async revoke(id: string): Promise<boolean> {
    return (await this.call({ cmd: "revoke", id })).revoked === true;
  }

  async list(): Promise<{ accounts: ChatAccount[]; invites: { id: string; expires_at: number }[] }> {
    const r = await this.call({ cmd: "list" });
    return { accounts: (r.accounts ?? []) as ChatAccount[], invites: (r.invites ?? []) as { id: string; expires_at: number }[] };
  }

  async ban(username: string): Promise<{ banned: boolean; sessions: number; messages: number }> {
    const r = await this.call({ cmd: "ban", username });
    return { banned: r.banned === true, sessions: Number(r.sessions ?? 0), messages: Number(r.messages ?? 0) };
  }
}
