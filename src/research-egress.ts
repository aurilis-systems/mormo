import { lookup as dnsLookup } from "node:dns/promises";
import { createServer, connect as netConnect, isIP, type Server, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { addressAllowed, canonicalIp, hostAllowed, type EgressRecord, type NetworkMode, type Verdict } from "./research-core.js";

// The research sandbox's only way out (docs/research-runner.md). The sandbox has no network
// interface besides loopback; its HTTP(S)_PROXY points at a forwarder that relays to this proxy's
// unix socket, which the worker runs outside the sandbox.
//
// Every request is checked twice: the name against the mode's policy, then every address it
// resolves to. The connection goes to the address that was checked, never to a fresh lookup, so
// a name that answers with a public address first and 127.0.0.1 the second time (DNS rebinding)
// still only reaches the public one. A name with any denied address is refused outright.
// The host's nftables rules for the worker's user (docs/research-runner-setup.sh) refuse the
// same ranges again, in case this code is ever wrong.

export type Resolver = (host: string) => Promise<string[]>;
export type Connector = (ip: string, port: number) => Socket;

const defaultResolver: Resolver = async (host) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);
const defaultConnector: Connector = (ip, port) => netConnect({ host: ip, port });

/** The host's own addresses, from its interfaces plus any given (a public IP behind NAT isn't on one). */
export function hostAddresses(extra: string[] = []): Set<string> {
  const out = new Set<string>();
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) out.add(canonicalIp(a.address));
  for (const e of extra) if (e.trim()) out.add(canonicalIp(e.trim()));
  return out;
}

export interface EgressOptions {
  mode: NetworkMode;
  hostIps: ReadonlySet<string>;
  resolve?: Resolver;
  connect?: Connector;
  now?: () => number;
  /** Requests kept in the log; past it they're only counted. */
  maxLog?: number;
  maxConnections?: number;
}

/** Check a host and port and pick the address to connect to. Shared by the proxy and the worker's own downloads. */
export async function checkedTarget(host: string, port: number, mode: NetworkMode, hostIps: ReadonlySet<string>, resolve: Resolver = defaultResolver): Promise<{ ok: true; ip: string } | { ok: false; reason: string; ip: string | null }> {
  const name = hostAllowed(host, port, mode);
  if (!name.ok) return { ...name, ip: null };
  const bare = host.replace(/^\[|\]$/g, "");
  let ips: string[];
  try {
    ips = isIP(bare) ? [bare] : await resolve(bare);
  } catch (e) {
    return { ok: false, reason: `lookup failed: ${(e as Error).message}`.slice(0, 200), ip: null };
  }
  if (!ips.length) return { ok: false, reason: "no addresses", ip: null };
  for (const ip of ips) {
    const v: Verdict = addressAllowed(ip, hostIps);
    if (!v.ok) return { ok: false, reason: v.reason, ip: canonicalIp(ip) };
  }
  return { ok: true, ip: canonicalIp(ips[0]!) };
}

/** Split "host:port" from a CONNECT line or a Host header, with IPv6 brackets. */
function splitHostPort(s: string, defPort: number): { host: string; port: number } | null {
  const m = /^(\[[0-9a-fA-F:.]+\]|[^:\[\]\s]+)(?::(\d{1,5}))?$/.exec(s.trim());
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : defPort;
  return port > 0 && port < 65536 ? { host: m[1]!, port } : null;
}

export class EgressProxy {
  readonly log: EgressRecord[] = [];
  dropped = 0;
  private server: Server;
  private open = new Set<Socket>();
  private opts: Required<Omit<EgressOptions, "hostIps" | "mode">> & Pick<EgressOptions, "hostIps" | "mode">;

  constructor(o: EgressOptions) {
    // resolve and connect after the spread: the worker passes them as undefined, which would replace a default.
    this.opts = { now: () => Date.now(), maxLog: 2000, maxConnections: 64, ...o, resolve: o.resolve ?? defaultResolver, connect: o.connect ?? defaultConnector };
    this.server = createServer((c) => this.handle(c));
  }

  listen(path: string): Promise<void> {
    return new Promise((ok, fail) => {
      this.server.once("error", fail);
      this.server.listen(path, () => ok());
    });
  }

  close(): Promise<void> {
    for (const s of this.open) s.destroy();
    return new Promise((ok) => this.server.close(() => ok()));
  }

  private record(r: Omit<EgressRecord, "at" | "bytes_in" | "bytes_out">): EgressRecord {
    const rec = { at: this.opts.now(), bytes_in: 0, bytes_out: 0, ...r, host: r.host.slice(0, 300), reason: r.reason?.slice(0, 200) ?? null };
    if (this.log.length < this.opts.maxLog) this.log.push(rec);
    else this.dropped++;
    return rec;
  }

  private handle(c: Socket): void {
    if (this.open.size >= this.opts.maxConnections) return void c.destroy();
    this.open.add(c);
    c.on("close", () => this.open.delete(c));
    c.on("error", () => c.destroy());
    c.setTimeout(30_000, () => c.destroy());
    let head = Buffer.alloc(0);
    const onData = (d: Buffer) => {
      head = Buffer.concat([head, d]);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) {
        if (head.length > 16 * 1024) c.destroy();
        return;
      }
      c.off("data", onData);
      c.pause();
      // One request that goes wrong costs that connection, never the worker and the trial with it.
      this.route(c, head.subarray(0, end).toString("latin1"), head.subarray(end + 4)).catch((e) => {
        console.error(`research egress: ${e}`);
        c.destroy();
      });
    };
    c.on("data", onData);
  }

  private async route(c: Socket, head: string, rest: Buffer): Promise<void> {
    const [line = "", ...headerLines] = head.split("\r\n");
    const [method = "", target = ""] = line.split(" ");
    let host: string;
    let port: number;
    let forward: Buffer | null = null;
    if (method === "CONNECT") {
      const hp = splitHostPort(target, 443);
      if (!hp) return this.refuse(c, method, target, 0, "bad CONNECT target");
      ({ host, port } = hp);
    } else {
      // Plain http:// through the proxy (public-web only, since fetch mode is https only). The
      // request goes on with an origin-form path, so the far side never sees the proxy form.
      let u: URL;
      try {
        u = new URL(target);
      } catch {
        return this.refuse(c, method, target, 0, "not a proxy request");
      }
      if (u.protocol !== "http:" || u.username || u.password) return this.refuse(c, method, u.host, 0, "only http:// URLs without credentials");
      host = u.hostname;
      port = u.port ? Number(u.port) : 80;
      const headers = headerLines.filter((l) => !/^(proxy-[a-z-]*|host|connection)\s*:/i.test(l));
      forward = Buffer.concat([Buffer.from(`${method} ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nConnection: close\r\n${headers.map((l) => `${l}\r\n`).join("")}\r\n`, "latin1"), rest]);
      rest = Buffer.alloc(0);
    }
    const t = await checkedTarget(host, port, this.opts.mode, this.opts.hostIps, this.opts.resolve);
    if (!t.ok) return this.refuse(c, method, host, port, t.reason, t.ip);
    const rec = this.record({ host, port, method: method.slice(0, 10), ip: t.ip, allowed: true, reason: null });
    const up = this.opts.connect(t.ip, port);
    this.open.add(up);
    up.on("close", () => {
      this.open.delete(up);
      c.destroy();
    });
    c.on("close", () => up.destroy());
    up.on("error", () => up.destroy());
    up.setTimeout(120_000, () => up.destroy());
    up.once("connect", () => {
      c.setTimeout(0);
      if (forward) up.write(forward);
      else c.write("HTTP/1.1 200 Connection established\r\n\r\n");
      if (rest.length) up.write(rest);
      up.on("data", (d: Buffer) => (rec.bytes_in += d.length));
      c.on("data", (d: Buffer) => (rec.bytes_out += d.length));
      c.pipe(up);
      up.pipe(c);
      c.resume();
    });
  }

  private refuse(c: Socket, method: string, host: string, port: number, reason: string, ip: string | null = null): void {
    this.record({ host, port, method: method.slice(0, 10), ip, allowed: false, reason });
    c.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nresearch egress filter: ${reason}\n`);
  }
}
