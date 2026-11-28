import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { basename } from "node:path";
import { z } from "zod";

// What Mormo (src/magnet.ts) and the torrent worker (src/magnet-worker.ts) share. Pure
// functions and file shapes only: the worker imports this and nothing that knows where
// Mormo's database, secrets or vault are.
//
// The two talk through a spool directory and nothing else:
//   jobs/<id>.json    written by Mormo, read by the worker. Its presence is the wish: while it
//                     exists the worker works on the job; when Mormo removes it (collected,
//                     rejected, cancelled) the worker stops and deletes its copy.
//   state/<id>.json   written by the worker: progress, then the file list on metadata.
//   state/worker.json written by the worker: heartbeat and VPN state.
//   data/<id>/        the worker's download. Mormo only reads it, and copies out (see magnet.ts).
// Everything the worker writes is untrusted: it handles torrent data from strangers.

export const GB = 1024 ** 3;

// ── Magnet links ──────────────────────────────────────────────────────────────

export interface Magnet {
  /** Lowercase hex: 40 chars for a v1 (btih) torrent, 64 for v2 (btmh, sha2-256 multihash stripped). */
  infohash: string;
  version: 1 | 2;
  /** The display name the link claims (untrusted, for listings only). */
  name?: string;
  trackers: string[];
  /** The link rebuilt from only the parts above, so nothing else in the original reaches the client. */
  uri: string;
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32ToHex(s: string): string {
  let bits = "";
  for (const c of s.toUpperCase()) bits += BASE32.indexOf(c).toString(2).padStart(5, "0");
  let hex = "";
  for (let i = 0; i + 4 <= bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

/**
 * Parse and normalise a magnet URI, or throw saying why not. Only the info hash, a display
 * name and http(s)/udp trackers survive: exact-source and acceptable-source URLs (xs, as) and
 * peer addresses (x.pe) are dropped, so a link can't make the client fetch an arbitrary URL.
 */
export function parseMagnet(input: string): Magnet {
  const raw = input.trim();
  if (raw.length > 8192) throw new Error("magnet link is too long");
  if (!/^magnet:\?/i.test(raw)) throw new Error("not a magnet link (must start with magnet:?)");
  if (/[\s<>"]/.test(raw)) throw new Error("magnet link contains spaces or markup");
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(raw.slice(raw.indexOf("?") + 1));
  } catch {
    throw new Error("magnet link doesn't parse");
  }
  let infohash: string | undefined;
  let version: 1 | 2 = 1;
  for (const [k, v] of params) {
    if (!/^xt(\.\d+)?$/.test(k)) continue;
    let m: RegExpExecArray | null;
    let h: string | undefined;
    let ver: 1 | 2 = 1;
    if ((m = /^urn:btih:([0-9a-f]{40})$/i.exec(v))) h = m[1]!.toLowerCase();
    else if ((m = /^urn:btih:([A-Z2-7]{32})$/i.exec(v))) h = base32ToHex(m[1]!);
    else if ((m = /^urn:btmh:1220([0-9a-f]{64})$/i.exec(v))) [h, ver] = [m[1]!.toLowerCase(), 2];
    else continue;
    // A hybrid torrent carries both; the v1 hash is what every client understands.
    if (!infohash || (version === 2 && ver === 1)) [infohash, version] = [h, ver];
  }
  if (!infohash) throw new Error("magnet link has no BitTorrent info hash (xt=urn:btih:… or urn:btmh:1220…)");
  if (/^0+$/.test(infohash)) throw new Error("magnet link's info hash is all zeros");
  const dn = params.get("dn")?.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200) || undefined;
  const trackers = [
    ...new Set(
      params
        .getAll("tr")
        .filter((t) => {
          try {
            const u = new URL(t);
            return ["http:", "https:", "udp:"].includes(u.protocol) && !!u.hostname && t.length <= 500;
          } catch {
            return false;
          }
        }),
    ),
  ].slice(0, 30);
  const q = new URLSearchParams();
  q.append("xt", version === 1 ? `urn:btih:${infohash}` : `urn:btmh:1220${infohash}`);
  if (dn) q.append("dn", dn);
  for (const t of trackers) q.append("tr", t);
  return { infohash, version, name: dn, trackers, uri: `magnet:?${q.toString()}` };
}

// ── Filenames ─────────────────────────────────────────────────────────────────

/**
 * One path component from a torrent, made safe to put on disk and in a URL: letters and
 * digits in any script, space and ._-()[] only. Control and format characters (a right-to-left
 * override that disguises ".exe" as ".txt") go, so do separators and leading dots.
 */
export function sanitizeName(s: string): string {
  const clean = s
    .normalize("NFC")
    .replace(/[^\p{L}\p{N} ._()[\]-]+/gu, "_")
    .replace(/_+/g, "_")
    .trim()
    .replace(/^[.\-\s]+/, "")
    .replace(/[.\s]+$/, "");
  let out = clean;
  while (Buffer.byteLength(out) > 120) out = out.slice(0, -1);
  return out || "file";
}

/** A relative path from a torrent's file list, each part sanitised, at most 8 deep. Never absolute, never "..". */
export function sanitizePath(p: string): string {
  const parts = p.split(/[/\\]+/).filter((x) => x && x !== "." && x !== "..");
  if (!parts.length) return "file";
  const keep = parts.length > 8 ? [...parts.slice(0, 7), parts.slice(7).join("_")] : parts;
  return keep.map(sanitizeName).join("/");
}

/** Sanitise a whole file list, keeping names unique ("a.txt", "a (2).txt"). */
export function sanitizePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  return paths.map((p) => {
    let s = sanitizePath(p);
    const dot = s.lastIndexOf(".");
    const [stem, ext] = dot > s.lastIndexOf("/") + 1 ?[s.slice(0, dot), s.slice(dot)] : [s, ""];
    for (let n = 2; seen.has(s.toLowerCase()); n++) s = `${stem} (${n})${ext}`;
    seen.add(s.toLowerCase());
    return s;
  });
}

// ── Content address ───────────────────────────────────────────────────────────

export interface ManifestEntry {
  path: string;
  size: number;
  sha256: string;
}

/**
 * The content's address. A single file: its own sha256, so the hash is checkable with
 * `sha256sum`. Several files: the sha256 of a manifest listing each file's hash, size and
 * sanitised path, sorted by path, one per line like sha256sum's output.
 */
export function contentSha(entries: ManifestEntry[]): { sha: string; manifest?: string } {
  if (!entries.length) throw new Error("no files");
  if (entries.length === 1) return { sha: entries[0]!.sha256 };
  const manifest = manifestText(entries);
  return { sha: createHash("sha256").update(manifest).digest("hex"), manifest };
}

export function manifestText(entries: ManifestEntry[]): string {
  return [...entries]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((e) => `${e.sha256}  ${e.size}  ${e.path}\n`)
    .join("");
}

export const isSha = (s: string) => /^[0-9a-f]{64}$/.test(s);

/** The private and public paths for a content hash. Refuses anything that isn't one. */
export function shaPath(sha: string): string {
  if (!isSha(sha)) throw new Error("not a sha256");
  return `/m/${sha}`;
}

// ── VPN ───────────────────────────────────────────────────────────────────────

export type VpnState = { ok: true; iface: string } | { ok: false; reason: string; iface?: string };

export interface VpnProbe {
  /** stat the WireGuard config: "ok", "missing", or "unreadable" (it exists; root-only is expected). */
  configStat(path: string): "ok" | "missing" | "unreadable";
  /** Non-loopback interfaces that carry an address, as this process's network namespace sees them. */
  interfaces(): string[];
  /** The interface's flags from /sys/class/net/<iface>/flags, or undefined when that can't be read. */
  ifaceFlags(iface: string): number | undefined;
}

export const sysProbe: VpnProbe = {
  configStat(path) {
    try {
      statSync(path);
      return "ok";
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EACCES" ? "unreadable" : "missing";
    }
  },
  ifaceFlags(iface) {
    try {
      return parseInt(readFileSync(`/sys/class/net/${iface}/flags`, "utf8").trim(), 16);
    } catch {
      return undefined;
    }
  },
  interfaces() {
    return Object.entries(networkInterfaces())
      .filter(([, addrs]) => addrs?.some((a) => !a.internal))
      .map(([name]) => name);
  },
};

/**
 * Whether torrent traffic may flow. Needs MORMO_MAGNET_WG_CONFIG to name a WireGuard config
 * that exists, and its interface (MORMO_MAGNET_VPN_IFACE, else the config's file name: wg0.conf
 * is wg0) up with an address. And it must be the only way out: the worker runs in a network
 * namespace holding just loopback and the WireGuard interface, so when the tunnel goes the
 * worker has no network at all. If any other interface is visible (the home LAN) it refuses:
 * there's no fallback to the home connection, not even through a misconfiguration.
 */
export function vpnState(env: Record<string, string | undefined>, probe: VpnProbe = sysProbe): VpnState {
  const conf = env.MORMO_MAGNET_WG_CONFIG?.trim();
  if (!conf) return { ok: false, reason: "VPN isn't configured (MORMO_MAGNET_WG_CONFIG is unset)" };
  const iface = env.MORMO_MAGNET_VPN_IFACE?.trim() || basename(conf).replace(/\.conf$/, "");
  if (!/^[A-Za-z0-9_.-]{1,15}$/.test(iface) || iface === "." || iface === "..") return { ok: false, reason: `bad VPN interface name ${JSON.stringify(iface)}` };
  if (probe.configStat(conf) === "missing") return { ok: false, iface, reason: `VPN config ${conf} doesn't exist` };
  const up = probe.interfaces();
  if (!up.includes(iface)) return { ok: false, iface, reason: `VPN interface ${iface} isn't up` };
  const others = up.filter((n) => n !== iface);
  if (others.length) return { ok: false, iface, reason: `the worker can reach other networks (${others.join(", ")}); it must run in the VPN's network namespace` };
  // Unreadable flags (sysfs from another namespace) don't count against it; the address check above does.
  const flags = probe.ifaceFlags(iface);
  if (flags !== undefined && !(flags & 0x1)) return { ok: false, iface, reason: `VPN interface ${iface} is down` };
  return { ok: true, iface };
}

// ── Spool files ───────────────────────────────────────────────────────────────

export const JOB_ID = /^[a-z0-9]{10}$/;

/** jobs/<id>.json: what Mormo asks for. */
export const JobFile = z.object({
  id: z.string().regex(JOB_ID),
  magnet: z.string().max(8192),
  max_bytes: z.number().int().positive(),
  /** Room left in the disk quota when queued; the worker rejects a torrent larger than this too. */
  quota_left_bytes: z.number().int(),
  seed_ratio: z.number().min(0).max(5),
  created_at: z.number(),
});
export type JobFile = z.infer<typeof JobFile>;

export const JOB_STATES = ["queued", "metadata", "downloading", "paused", "complete", "rejected", "failed"] as const;

/** state/<id>.json: what the worker reports. Parsed strictly; names in it are torrent data. */
export const JobState = z.object({
  id: z.string().regex(JOB_ID),
  state: z.enum(JOB_STATES),
  name: z.string().max(500).optional(),
  total_bytes: z.number().int().min(0).optional(),
  done_bytes: z.number().int().min(0).optional(),
  peers: z.number().int().min(0).optional(),
  speed_bps: z.number().min(0).optional(),
  eta_s: z.number().min(0).optional(),
  files: z.array(z.object({ path: z.string().max(2000), size: z.number().int().min(0) })).max(10_000).optional(),
  error: z.string().max(500).optional(),
  at: z.number(),
});
export type JobState = z.infer<typeof JobState>;

/** state/worker.json: the worker's heartbeat. */
export const WorkerState = z.object({
  vpn: z.enum(["up", "down"]),
  iface: z.string().max(20).optional(),
  reason: z.string().max(300).optional(),
  at: z.number(),
});
export type WorkerState = z.infer<typeof WorkerState>;

/** Why a torrent of this size can't be taken, or undefined if it fits. Checked as soon as metadata arrives. */
export function overCap(total: number, maxBytes: number, quotaLeft: number): string | undefined {
  const gb = (n: number) => `${(n / GB).toFixed(n < 10 * GB ? 1 : 0)} GB`;
  if (total > maxBytes) return `${gb(total)} is over the ${gb(maxBytes)} per-download cap`;
  if (total > quotaLeft) return `${gb(total)} doesn't fit in the disk quota (${gb(Math.max(0, quotaLeft))} left)`;
  return undefined;
}
