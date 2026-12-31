import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

// Fetching URLs that came from somewhere else (feeds the owner added, links in content):
// only public internet addresses, never loopback, private networks, the tailnet or
// link-local, checked again at every redirect. Keeps a URL from reaching the server's
// own services or the owner's other machines.

function privateV4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number) as [number, number];
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
}

/** An IPv6 address as eight 16-bit groups (a dotted IPv4 tail becomes the last two). */
function groupsV6(ip: string): number[] {
  let s = ip.toLowerCase().replace(/%.*$/, "");
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const [a, b, c, d] = v4[1]!.split(".").map(Number) as [number, number, number, number];
    s = s.slice(0, -v4[1]!.length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = s.includes("::") ? s.split("::") : [s, undefined];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : Array(8 - h.length - t.length).fill("0");
  return [...h, ...fill, ...t].map((g) => parseInt(g || "0", 16));
}

const v4of = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

function privateV6(ip: string): boolean {
  const g = groupsV6(ip);
  const zero = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (g.length !== 8 || g.some((x) => Number.isNaN(x))) return true;
  if (zero(8) || (zero(7) && g[7] === 1)) return true;
  // IPv4 inside IPv6: mapped (::ffff:a.b.c.d, which URL parsing rewrites to hex groups),
  // compatible (::a.b.c.d), NAT64 (64:ff9b::/96) and 6to4 (2002:aabb:ccdd::). Each can
  // reach the IPv4 address it carries, so it's judged as that address.
  if ((zero(5) && g[5] === 0xffff) || zero(6)) return privateV4(v4of(g[6]!, g[7]!));
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return privateV4(v4of(g[6]!, g[7]!));
  if (g[0] === 0x2002) return privateV4(v4of(g[1]!, g[2]!));
  // Unique local, link-local, site-local (deprecated) and multicast.
  return (g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0 || (g[0]! & 0xff00) === 0xff00;
}

export function privateAddress(ip: string): boolean {
  return isIP(ip) === 4 ? privateV4(ip) : isIP(ip) === 6 ? privateV6(ip) : true;
}

async function assertPublic(url: URL): Promise<void> {
  if (url.protocol !== "https:") throw new Error("only https URLs");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const ips = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (!ips.length || ips.some(privateAddress)) throw new Error(`${url.hostname} isn't a public internet address`);
}

/** With redirect: "manual", a redirect is returned as it is, for a caller with its own rule on where one may lead. */
export async function publicFetch(input: string, init: RequestInit = {}, maxRedirects = 3): Promise<Response> {
  let url = new URL(input);
  for (let hop = 0; ; hop++) {
    await assertPublic(url);
    const res = await fetch(url, { ...init, redirect: "manual" });
    if (res.status < 300 || res.status >= 400 || !res.headers.get("location") || init.redirect === "manual") return res;
    if (hop >= maxRedirects) throw new Error("too many redirects");
    url = new URL(res.headers.get("location")!, url);
  }
}
