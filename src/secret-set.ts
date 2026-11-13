import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { Secrets } from "./secrets.js";

// Store a secret from a terminal on ganymede, as the mormo user:
//   node dist/secret-set.js "<label>"
// The value is read from stdin: typed without echo on a terminal, or piped (e.g. over ssh
// from the owner's Mac). It never appears in argv, the shell history or the output.

async function readHidden(): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  }
  process.stderr.write("Value (hidden): ");
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolve, reject) => {
    let v = "";
    stdin.on("data", (b: Buffer) => {
      for (const ch of b.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          process.stderr.write("\n");
          return resolve(v);
        }
        if (ch === "\u0003") {
          stdin.setRawMode(false);
          process.stderr.write("\n");
          return reject(new Error("cancelled"));
        }
        if (ch === "\u007f" || ch === "\b") v = v.slice(0, -1);
        else v += ch;
      }
    });
  });
}

const label = process.argv[2];
if (!label) {
  process.stderr.write("usage: secret-set <label>\n");
  process.exit(2);
}
try {
  const cfg = loadConfig();
  const secrets = new Secrets(openDb(cfg.home), cfg.home, cfg.pages.base_url);
  const r = secrets.set(label, await readHidden());
  process.stderr.write(`${r.replaced ? "Replaced" : "Stored"} ${r.label}${r.last4 ? `, ends in ${r.last4}` : ""}.\n`);
} catch (e) {
  // Errors from here name the label at most, never the value.
  process.stderr.write(`Not stored: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
}
