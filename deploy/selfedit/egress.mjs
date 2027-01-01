// The only way out for an app's build: node egress.mjs serve | relay <packages port> <model port>
//
// A build of an app (docs/apps.md) runs in a network of its own, with nothing in it: not the internet, not the
// tailnet, not this server's own services. "serve" runs outside, as its own user, and listens on two
// unix sockets. packages/sock is a proxy to the public package registries and nowhere else. model/sock
// passes model requests to the API and adds the key, so no build ever holds one. "relay" runs inside the
// build and gives those sockets a port each, because npm and Claude Code can't use a socket.
import { createServer, request } from "node:http";
import { request as tls } from "node:https";
import { connect, createServer as tcp } from "node:net";
import { chmodSync, rmSync } from "node:fs";
import { join } from "node:path";

const DIR = process.env.MORMO_EGRESS_DIR ?? "/run/mormo-egress";
const REGISTRIES = new Set((process.env.MORMO_EGRESS_REGISTRIES ?? "registry.npmjs.org:443,pypi.org:443,files.pythonhosted.org:443").split(","));
const API = new URL(process.env.MORMO_EGRESS_API ?? "https://api.anthropic.com");
/** What writing a change needs, and nothing else the key could do (files, batches, admin). */
const MODEL_PATH = /^\/v1\/messages(\/count_tokens)?(\?[\w=&.-]*)?$/;

const sockets = { packages: join(DIR, "packages/sock"), model: join(DIR, "model/sock") };
const refuse = (res, why) => res.writeHead(403, { "content-type": "text/plain" }).end(`${why}\n`);

function serve() {
  const packages = createServer((_, res) => refuse(res, "only the package registries, over https"));
  packages.on("connect", (req, client, head) => {
    client.on("error", () => client.destroy());
    if (!REGISTRIES.has(req.url)) {
      console.log(`refused ${String(req.url).slice(0, 200)}`);
      return client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    }
    const [host, port] = req.url.split(":");
    // A registry that can't be reached is an error within seconds, not a build that hangs.
    const late = setTimeout(() => out.destroy(new Error("timed out")), 15_000);
    const out = connect({ host, port: Number(port) }, () => {
      clearTimeout(late);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      out.write(head);
      out.pipe(client).pipe(out);
    });
    out.on("error", (e) => {
      clearTimeout(late);
      console.log(`couldn't reach ${host}: ${e.message}`);
      client.destroy();
    });
    client.on("close", () => out.destroy());
  });

  const model = createServer((req, res) => {
    if (req.method !== "POST" || !MODEL_PATH.test(req.url)) return refuse(res, "only model requests");
    const { host, connection, authorization, "x-api-key": _, "proxy-authorization": __, ...headers } = req.headers;
    const up = (API.protocol === "https:" ? tls : request)(new URL(req.url, API), { method: "POST", headers: { ...headers, "x-api-key": process.env.ANTHROPIC_API_KEY ?? "" } }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    up.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end("couldn't reach the API\n")));
    res.on("close", () => up.destroy());
    req.pipe(up);
  });
  // A long answer can be quiet for minutes.
  model.requestTimeout = 0;

  for (const [name, server] of Object.entries({ packages, model })) {
    rmSync(sockets[name], { force: true });
    server.listen(sockets[name], () => chmodSync(sockets[name], 0o660));
  }
}

function relay() {
  for (const [name, port] of Object.entries({ packages: process.argv[3], model: process.argv[4] })) {
    tcp((client) => {
      const out = connect(sockets[name]);
      client.on("error", () => out.destroy());
      out.on("error", () => client.destroy());
      client.pipe(out).pipe(client);
    }).listen(Number(port), "127.0.0.1");
  }
}

const mode = { serve, relay }[process.argv[2]];
if (!mode) throw new Error("usage: egress.mjs serve | relay <packages port> <model port>");
mode();
