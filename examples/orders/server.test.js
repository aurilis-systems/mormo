import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "./server.js";

test("orders are kept, found by name or item, and shown safely", async (t) => {
  const server = app(mkdtempSync(join(tmpdir(), "orders-"))).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((ready) => server.once("listening", ready));
  const at = `http://127.0.0.1:${server.address().port}`;
  const add = (order) => fetch(`${at}/orders`, { method: "POST", body: new URLSearchParams(order), redirect: "manual" });

  assert.equal((await fetch(`${at}/healthz`)).status, 200);
  assert.equal((await add({ customer: "Table 4", item: "Lemon cake", due: "2099-05-01" })).status, 303);
  assert.equal((await add({ customer: "<b>Table 5</b>", item: "Muffins", due: "2099-05-02" })).status, 303);
  assert.equal((await add({ customer: "Table 6", item: "Bread", due: "soon" })).status, 400);

  const found = await (await fetch(`${at}/orders?q=LEMON`)).json();
  assert.deepEqual(found.map((o) => o.customer), ["Table 4"]);
  const page = await (await fetch(at)).text();
  assert.ok(page.includes("Muffins") && !page.includes("<b>Table 5"));
});
