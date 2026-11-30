// The chat app's settings. It shares nothing with Mormo: no config file, no secrets, no
// database. Everything comes from the environment its systemd unit sets (chat/deploy/).

/**
 * The app's name, shown in the page title, the install prompt and the passkey dialog. A
 * placeholder until the owner picks one; this is the only place to change it. The encryption
 * protocol's labels (public/e2e.js) don't use it, so renaming never breaks old messages.
 */
export const APP_NAME = "chat app";

export interface ChatConfig {
  /** The public origin, exactly as browsers send it, e.g. https://chat.example.org. */
  origin: string;
  /** Loopback only: Caddy is the one thing that talks to this port. */
  host: string;
  port: number;
  /** accounts.db lives here (/var/lib/chat on the server). */
  stateDir: string;
  /** The Unix socket Mormo calls, group chat-admin, mode 0660. */
  adminSocket: string;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ChatConfig {
  const origin = env.CHAT_ORIGIN ?? "";
  const u = URL.canParse(origin) ? new URL(origin) : undefined;
  // Passkeys and the __Host- cookie need https; http is allowed for localhost while developing.
  if (!u || u.origin !== origin || (u.protocol !== "https:" && u.hostname !== "localhost")) {
    throw new Error("CHAT_ORIGIN must be the app's https origin, e.g. https://chat.example.org");
  }
  const host = env.CHAT_HOST ?? "127.0.0.1";
  if (!LOOPBACK.has(host)) throw new Error("CHAT_HOST must be a loopback address; Caddy serves the public side");
  const port = Number(env.CHAT_PORT ?? 8790);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("CHAT_PORT must be a port number");
  return {
    origin,
    host,
    port,
    stateDir: env.CHAT_STATE_DIR ?? "/var/lib/chat",
    adminSocket: env.CHAT_ADMIN_SOCKET ?? "/run/chat/admin.sock",
  };
}
