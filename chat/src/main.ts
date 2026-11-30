import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startAdmin } from "./admin.ts";
import { loadConfig } from "./config.ts";
import { log } from "./log.ts";
import { Queue } from "./queue.ts";
import { RateLimiter } from "./ratelimit.ts";
import { createChatServer } from "./server.ts";
import { Store } from "./store.ts";

// The chat app's process: the public HTTP server on loopback, the admin socket for Mormo, and a
// sweeper that deletes expired messages, invites, challenges, sessions and rate-limit counters
// every minute. Started by chat/deploy/chat-app.service as user chat.

// Node prints uncaught errors with their message, which could quote request data; log a code instead.
process.on("uncaughtException", () => {
  log("error", "uncaught");
  process.exit(1);
});
process.on("unhandledRejection", () => {
  log("error", "unhandled_rejection");
  process.exit(1);
});

const cfg = loadConfig();
const store = new Store(join(cfg.stateDir, "accounts.db"), { origin: cfg.origin, rpId: new URL(cfg.origin).hostname });
const queue = new Queue();
const limiter = new RateLimiter();
const publicDir = fileURLToPath(new URL("../public/", import.meta.url));

const http = createChatServer({ store, queue, limiter, origin: cfg.origin, publicDir });
http.listen(cfg.port, cfg.host);
const admin = startAdmin(cfg.adminSocket, store, queue);

const sweeper = setInterval(() => {
  const n = queue.sweep() + store.sweep() + limiter.sweep();
  if (n > 0) log("sweep", undefined, { deleted: n, queued: queue.count });
}, 60_000);

log("start");

function stop(): void {
  clearInterval(sweeper);
  admin.close();
  http.close();
  http.closeAllConnections();
  store.close();
  log("stop");
  process.exit(0);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
