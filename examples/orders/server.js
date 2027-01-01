// A small order list. It follows the few rules a service has to (docs/apps.md in Mormo's repository):
// listen on HOST and PORT, answer /healthz, and keep everything in DATA_DIR.
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function app(dataDir) {
  const db = new DatabaseSync(join(dataDir, "orders.db"));
  db.exec("CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY, customer TEXT NOT NULL, item TEXT NOT NULL, due TEXT NOT NULL)");

  const find = (q) => db.prepare("SELECT * FROM orders WHERE instr(lower(customer || ' ' || item), lower(?)) ORDER BY id").all(q);

  const page = (q) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Orders</title>
<h1>Orders</h1>
<form><input name="q" value="${esc(q)}" aria-label="Search"> <button>Search</button></form>
<ul>${find(q).map((o) => `<li>${esc(o.due)}: ${esc(o.item)} for ${esc(o.customer)}</li>`).join("")}</ul>
<form method="post" action="/orders">
<input name="customer" placeholder="Customer" required> <input name="item" placeholder="Item" required>
<input name="due" type="date" aria-label="Due" required> <button>Add</button></form>`;

  return createServer(async (req, res) => {
    const url = new URL(req.url, "http://app");
    const send = (status, type, body) => res.writeHead(status, { "content-type": `${type}; charset=utf-8` }).end(body);
    const q = url.searchParams.get("q") ?? "";
    if (url.pathname === "/healthz") return send(200, "text/plain", "ok");
    if (req.method === "GET" && url.pathname === "/") return send(200, "text/html", page(q));
    if (req.method === "GET" && url.pathname === "/orders") return send(200, "application/json", JSON.stringify(find(q)));
    if (req.method === "POST" && url.pathname === "/orders") {
      let body = "";
      for await (const part of req) if ((body += part).length > 10_000) return send(413, "text/plain", "too long");
      const f = new URLSearchParams(body);
      const [customer, item, due] = ["customer", "item", "due"].map((k) => (f.get(k) ?? "").trim());
      if (!customer || !item || !/^\d{4}-\d{2}-\d{2}$/.test(due)) return send(400, "text/plain", "an order needs a customer, an item and a date");
      db.prepare("INSERT INTO orders (customer, item, due) VALUES (?, ?, ?)").run(customer, item, due);
      return res.writeHead(303, { location: "/" }).end();
    }
    send(404, "text/plain", "not found");
  });
}

if (import.meta.main) app(process.env.DATA_DIR ?? ".").listen(Number(process.env.PORT ?? 8080), process.env.HOST ?? "127.0.0.1");
