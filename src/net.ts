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

function privateV6(ip: string): boolean {
  const s = ip.toLowerCase();
  if (s === "::" || s === "::1") return true;
  if (s.startsWith("::ffff:")) return privateV4(s.slice(7));
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s);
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

export async function publicFetch(input: string, init: RequestInit = {}, maxRedirects = 3): Promise<Response> {
  let url = new URL(input);
  for (let hop = 0; ; hop++) {
    await assertPublic(url);
    const res = await fetch(url, { ...init, redirect: "manual" });
    if (res.status < 300 || res.status >= 400 || !res.headers.get("location")) return res;
    if (hop >= maxRedirects) throw new Error("too many redirects");
    url = new URL(res.headers.get("location")!, url);
  }
}
