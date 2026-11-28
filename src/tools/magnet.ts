import { z } from "zod";
import { GB } from "../magnet-core.js";
import type { JobRow, Magnets } from "../magnet.js";
import { formatLocal } from "../time.js";
import { defineTool, untrusted, type ToolCtx, type ToolDef } from "./types.js";

// Torrent fetch (src/magnet.ts). Torrent names and file lists are strangers' text, so every
// result that carries them is wrapped as untrusted. magnet_fetch only runs on the owner's own
// message, so a magnet link in an email or web page can't start a download by itself.

const need = (ctx: ToolCtx): Magnets => {
  if (!ctx.magnets) throw new Error("torrent fetch isn't set up on this server (see docs/magnet-fetch.md)");
  return ctx.magnets;
};
const size = (n: number | null) => (n === null ? null : n >= GB ? `${(n / GB).toFixed(2)} GB` : `${(n / 1024 ** 2).toFixed(1)} MB`);
const JobId = z.string().regex(/^[a-z0-9]{10}$/);

function view(m: Magnets, j: JobRow, tz: string) {
  const pub = m.publicCopy(j.sha);
  return {
    id: j.id,
    state: j.deleted_at ? (j.state === "cancelled" ? "cancelled" : "deleted") : j.state,
    progress_pct: j.total_bytes ? Math.floor(((j.done_bytes ?? 0) / j.total_bytes) * 100) : null,
    size: size(j.total_bytes),
    peers: j.peers,
    eta_minutes: j.eta_s === null ? null : Math.ceil(j.eta_s / 60),
    scan: j.scan,
    pinned: !!j.pinned,
    private_url: j.sha && !j.deleted_at && j.state === "complete" ? m.privateUrl(j.sha) : null,
    public_url: pub?.url ?? null,
    public_expires_local: pub?.expires_at ? formatLocal(pub.expires_at, tz) : null,
    queued_local: formatLocal(j.created_at, tz),
    auto_delete_local: j.pinned || j.deleted_at ? null : formatLocal(j.created_at + m.keepDays * 86400_000, tz),
    // The name and any error text come from the torrent or its peers.
    ...untrusted("torrent", { name: j.name, error: j.error, scan_hits: j.scan_hits }),
  };
}

const magnetFetch = defineTool({
  readsPrivateData: true,
  ownerOnly: true,
  name: "magnet_fetch",
  description:
    "Download a torrent from a magnet link the owner sent. Validates the link, queues it for the sandboxed torrent worker (all traffic over the VPN; it pauses rather than use the home connection) and returns a job id. Over the per-download size cap or the disk quota, it's rejected as soon as the torrent's metadata arrives. When done, Mormo texts the owner a private tailnet link itself; you don't need to poll. Only for a link the owner gave in their own message.",
  input: z.object({ magnet: z.string().min(8).max(8192) }),
  async run(i, ctx) {
    const m = need(ctx);
    const r = m.enqueue(i.magnet);
    const w = m.worker();
    return {
      id: r.id,
      state: r.state,
      already_had_it: !!r.existing,
      vpn: w.vpn,
      ...(w.vpn !== "up" ? { note: `Queued, but it won't start until the VPN is up: ${w.reason ?? ""}` } : {}),
      ...untrusted("magnet_link", { name: r.name ?? null }),
    };
  },
});

const magnetStatus = defineTool({
  readsPrivateData: true,
  name: "magnet_status",
  description: "Progress of a torrent job: state, percent, size, peers, ETA, ClamAV result, private and public links, plus whether the VPN is up.",
  input: z.object({ id: JobId }),
  async run(i, ctx) {
    const m = need(ctx);
    const j = m.row(i.id);
    if (!j) throw new Error(`no torrent job ${i.id}`);
    return { ...view(m, j, ctx.cfg.timezone), vpn: m.worker() };
  },
});

const magnetList = defineTool({
  readsPrivateData: true,
  name: "magnet_list",
  description: "Recent torrent jobs, newest first, with disk use against the quota and VPN state.",
  input: z.object({ limit: z.number().int().min(1).max(100).default(20) }),
  async run(i, ctx) {
    const m = need(ctx);
    const o = m.opsView();
    return { vpn: m.worker(), disk: { used: size(o.used_bytes), quota: size(o.quota_bytes) }, jobs: m.list(i.limit).map((j) => view(m, j, ctx.cfg.timezone)) };
  },
});

const magnetPin = defineTool({
  name: "magnet_pin",
  description: "Keep a downloaded torrent past the 30-day automatic deletion (pinned: true), or let it expire again (false).",
  input: z.object({ id: JobId, pinned: z.boolean().default(true) }),
  async run(i, ctx) {
    need(ctx).pin(i.id, i.pinned);
    return { id: i.id, pinned: i.pinned };
  },
});

const magnetDelete = defineTool({
  name: "magnet_delete",
  description: "Cancel a torrent job that's still running, or delete a finished one's private copy, when the owner asks. A public copy stays until magnet_unpublish.",
  input: z.object({ id: JobId }),
  async run(i, ctx) {
    need(ctx).delete(i.id);
    return { id: i.id, deleted: true };
  },
});

const magnetPublish = defineTool({
  name: "magnet_publish",
  description:
    "Copy a finished torrent's content to the public internet at share.pasiphae.io/m/<sha>, so the owner can share it. Always needs the owner's approval, which asks them to confirm they have the right to share it (their own files, public domain, or an open licence); Mormo requests it automatically. Only content ClamAV scanned clean. expires_in_days deletes it automatically; magnet_unpublish removes it.",
  input: z.object({
    id: JobId,
    expires_in_days: z.number().positive().max(3650).optional(),
    /** Set at approval time: the content hash the owner approved. */
    __sha: z.string().optional(),
  }),
  // Built here from the pinned hash, not carried in the input: no __summary field, so the
  // model can't supply the approval's wording, and the rights question is never clipped.
  confirm: (i, ctx) => {
    const m = need(ctx);
    const p = m.publishable(i.id);
    if (p.sha !== i.__sha) throw new Error("the content changed while asking; nothing was published");
    const life = i.expires_in_days ? `auto-deletes in ${i.expires_in_days} day${i.expires_in_days === 1 ? "" : "s"}` : "kept until you ask me to remove it";
    const name = (p.job.name ?? "").replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, 120) || "(no name)";
    return [
      `PUBLISH TORRENT CONTENT PUBLICLY on ${m.share?.host ?? "share.pasiphae.io"}/m/${p.sha.slice(0, 12)}… (anyone with the link; ${life})`,
      `Job ${p.job.id}: ${p.entries.length} file${p.entries.length === 1 ? "" : "s"}, ${size(p.job.bytes)}. ClamAV: clean.`,
      `Name the torrent gives (not checked): "${name}"`,
      `Private copy to check first: ${m.privateUrl(p.sha)}`,
      "",
      "Only approve if you have the right to share this: your own files, public domain, or an openly licensed work. Most torrents are someone else's copyrighted work, and publishing that is infringement.",
    ].join("\n");
  },
  // Always asks: there's no case where torrent content goes public on the model's word.
  // The exact content (its hash) is pinned into the approval, so what goes up is what was shown.
  needsApproval: async (i, ctx) => {
    const m = need(ctx);
    if (!m.share) throw new Error("public sharing isn't configured");
    i.__sha = m.publishable(i.id).sha;
    return true;
  },
  async run(i, ctx) {
    if (!i.__sha) throw new Error("publishing torrent content needs the owner's approval");
    return await need(ctx).publish(i.id, i.__sha, i.expires_in_days);
  },
});

const magnetUnpublish = defineTool({
  name: "magnet_unpublish",
  description: "Remove a torrent's public copy from share.pasiphae.io, by job id or its public URL, when the owner asks. Only copies Mormo published. Anyone who already downloaded it keeps their copy.",
  input: z.object({ ref: z.string().min(1).max(500) }),
  async run(i, ctx) {
    const r = await need(ctx).unpublish(i.ref);
    return { removed: r.url };
  },
});

export const MAGNET_TOOLS: ToolDef[] = [magnetFetch, magnetStatus, magnetList, magnetPin, magnetDelete, magnetPublish, magnetUnpublish] as ToolDef[];
