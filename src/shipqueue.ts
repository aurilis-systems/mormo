import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { kvGet, kvSet, type DB } from "./db.js";
import type { BuildResult, SelfEdit } from "./selfedit.js";
import type { Card } from "./cards.js";

// One ship offer at a time. The shipper stops the builder before it deploys (a running build
// dies) and ships every approval it finds against the main it started from (the second fails
// with "main changed"). So Mormo's watcher holds a finished build as "ready, offer queued"
// while a build is running, a ship is verifying or deploying, or a ship approval is waiting,
// and sends the next offer, oldest first, once none of those holds. Holding is only about
// when the ask goes out: the offer itself is the same code-made approval of the exact diff.
//
// Each app (docs/apps.md) has its own builder and shipper, so it has its own line: nothing an app
// does holds up Mormo's ships, or another app's. `project` is the app; undefined is Mormo itself.

/**
 * An approval the shipper took but says nothing about counts as in progress for this long, then
 * it's lost (lostShips): the owner is told, and it stops holding offers back.
 */
export const SHIP_STUCK_MS = 30 * 60_000;
/** While the shipper does note its step, it's believed for longer: its unit stops it after an hour. */
const SHIP_MAX_MS = 75 * 60_000;

/** Whether startup found this build "building" with no builder running: it was killed. */
export const interrupted = (db: DB, id: string | number): boolean => !!kvGet(db, `selfedit.interrupted.${id}`);

/** Whether the owner archived this build (src/archive.ts): it's out of the lists, and can't ship. */
export const archived = (db: DB, id: string | number): boolean => !!kvGet(db, `selfedit.archived.${id}`);

/** Whether the shipper has given an outcome since an approval. Its times are whole seconds. */
function answered(se: Pick<SelfEdit, "shipped">, id: string, approvedAt: number): boolean {
  const s = se.shipped(id);
  return !!s && (ms(s.at) ?? 0) + 999 >= approvedAt;
}

/**
 * Whether this build's own ship is under way: approved and waiting for the shipper, or taken by it
 * with no outcome yet. The approved folder alone can't say, because the shipper empties it.
 */
export function shipUnderWay(se: Pick<SelfEdit, "currentShip" | "approval" | "shipped" | "projectOf">, id: string, now: number): boolean {
  const current = se.currentShip(se.projectOf(id));
  if (current?.id === id && now - ms(current.step_at)! < SHIP_MAX_MS) return true;
  const a = se.approval(id);
  if (!a || a.waiting) return !!a;
  return !answered(se, id, a.at) && now - a.at <= SHIP_STUCK_MS;
}

export type Blocker = { kind: "build" | "ship" | "push" | "offer"; id: string };

/** Why an offer waits, in the owner's words. */
export function waitText(b: Blocker): string {
  if (b.kind === "build") return `waiting for build #${b.id}`;
  if (b.kind === "ship") return `waiting for #${b.id} to ship`;
  if (b.kind === "push") return `waiting for #${b.id} to reach GitHub`;
  return `waiting on the ship approval for #${b.id}`;
}

/**
 * Whether the builder's unit is running (a oneshot is "activating" while it builds). Mormo can
 * only ask systemd, not look at the builder's processes (another user). If systemd can't be
 * asked, it counts as live: better to leave a dead build to the timeout than call a live one dead.
 */
export function builderLive(unit = "mormo-builder.service"): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("systemctl", ["is-active", unit], { timeout: 10_000 }, (err, stdout) => {
      const state = String(stdout ?? "").trim();
      // is-active exits non-zero for anything but "active", with the state still on stdout.
      if (err && !state) return resolve(true);
      resolve(/^(active|activating|reloading|deactivating)$/.test(state));
    });
  });
}

/** The build a waiting code_ship approval is for, from the open approvals. */
export function pendingShipId(pending: { tool: string; input: unknown }[]): string | undefined {
  const a = pending.find((p) => p.tool === "code_ship");
  const id = (a?.input as { id?: unknown } | undefined)?.id;
  return a ? (typeof id === "string" ? id : "?") : undefined;
}

/** The card for a build found dead at startup. */
export function interruptedCard(id: string, title: string, link: string, now: number): Card {
  return {
    title: `Self-edit #${id} interrupted${title.trim() ? `: ${title.trim()}` : ""}`,
    kind: `Self-edit #${id}`,
    status: "interrupted",
    summary: "It was still building when Mormo restarted, and the builder isn't running any more.",
    at: now,
    link: { href: link, label: "Full review" },
  };
}

/** A requeue keeps the brief; the title says what it redoes (and fits code_change_request's 72). */
export function requeueTitle(id: string, title: string): string {
  const t = `Requeue #${id}: ${title}`;
  return t.length > 72 ? `${t.slice(0, 71)}…` : t;
}

// Times from the builder and shipper are seconds, Mormo's milliseconds.
const ms = (t: number | undefined) => (t === undefined ? undefined : t < 1e12 ? t * 1000 : t);

export class ShipQueue {
  constructor(
    private se: Pick<SelfEdit, "jobs" | "result" | "shipped" | "currentShip" | "approval" | "projectOf" | "folder">,
    private db: DB,
    private dir: string,
    /** The id of a code_ship approval for that project waiting on the owner, if any (from the approvals table). */
    private pendingShip: (project: string | undefined) => string | undefined,
  ) {}

  /** A build still running: building, and neither timed out nor found dead at startup. */
  runningBuild(project?: string): string | undefined {
    return this.se
      .jobs()
      .filter((j) => j.project === project && j.status === "building" && !kvGet(this.db, `selfedit.timed_out.${j.id}`) && !interrupted(this.db, j.id))
      .map((j) => j.id)
      .sort((a, b) => Number(a) - Number(b))[0];
  }

  /**
   * A ship the shipper has or is about to: the one it says it's on, an approval it hasn't picked
   * up, or one it took a while ago with no outcome since.
   */
  shipping(now: number, project?: string): string | undefined {
    const current = this.se.currentShip(project);
    if (current && now - ms(current.step_at)! < SHIP_MAX_MS) return current.id;
    return this.waiting(project)[0] ?? this.unreported().find((x) => now - x.at <= SHIP_STUCK_MS && this.se.projectOf(x.id) === project)?.id;
  }

  /** Approvals the shipper hasn't picked up, oldest first. */
  waiting(project?: string): string[] {
    try {
      return readdirSync(join(project === undefined ? this.dir : this.se.folder(project), "approved")).filter((f) => /^\d+\.json$/.test(f)).map((f) => f.slice(0, -5)).sort((a, b) => Number(a) - Number(b));
    } catch {
      return [];
    }
  }

  /** Approvals the shipper took (Mormo can't read where it puts them) and hasn't given an outcome for. */
  private unreported(): { id: string; at: number }[] {
    return (this.db.prepare("SELECT key FROM kv WHERE key LIKE 'selfedit.approved.%'").all() as { key: string }[]).flatMap(({ key }) => {
      const id = key.slice("selfedit.approved.".length);
      const a = this.se.approval(id);
      if (!a || a.waiting) return [];
      return answered(this.se, id, a.at) ? [] : [{ id, at: a.at }];
    });
  }

  /**
   * Called on each poll: ships that were approved and taken, and then nothing. The shipper reports
   * even a ship that was killed, so this is for when it couldn't. Each is returned once.
   */
  lostShips(now: number): string[] {
    return this.unreported()
      .filter((x) => x.id !== this.shipping(now, this.se.projectOf(x.id)) && now - x.at > SHIP_STUCK_MS && kvGet(this.db, `selfedit.ship_lost.${x.id}`) !== String(x.at))
      .map((x) => {
        kvSet(this.db, `selfedit.ship_lost.${x.id}`, String(x.at));
        return x.id;
      });
  }

  /** What holds back a new ship offer now, if anything. A running build first: it's what a ship would kill. */
  blocker(now: number, project?: string): Blocker | undefined {
    const build = this.runningBuild(project);
    if (build) return { kind: "build", id: build };
    const ship = this.shipping(now, project);
    if (ship) return { kind: "ship", id: ship };
    // Deployed, but the push failed: the shipper refuses everything until it's through.
    const unpushed = this.se.jobs().find((j) => j.project === project && this.se.shipped(j.id)?.push === "failed");
    if (unpushed) return { kind: "push", id: unpushed.id };
    const offer = this.pendingShip(project);
    if (offer) return { kind: "offer", id: offer };
    return undefined;
  }

  /** Hold a ready build's offer until nothing blocks it. An archived one isn't offered. */
  hold(id: string, now: number): void {
    if (archived(this.db, id)) return;
    if (!kvGet(this.db, `selfedit.offer_queued.${id}`)) kvSet(this.db, `selfedit.offer_queued.${id}`, String(now));
  }

  isHeld(id: string): boolean {
    return !!kvGet(this.db, `selfedit.offer_queued.${id}`);
  }

  /** Held offers, oldest first. */
  held(): string[] {
    return (this.db.prepare("SELECT key, value FROM kv WHERE key LIKE 'selfedit.offer_queued.%' AND value != ''").all() as { key: string; value: string }[])
      .map((r) => ({ id: r.key.slice("selfedit.offer_queued.".length), at: Number(r.value) }))
      .sort((a, b) => a.at - b.at || Number(a.id) - Number(b.id))
      .map((r) => r.id);
  }

  /** Its offer went out (or it can't ship any more): off the queue. */
  offered(id: string): void {
    kvSet(this.db, `selfedit.offer_queued.${id}`, "");
  }

  /**
   * The held build to offer now, oldest first, or nothing while something blocks. The caller
   * makes the approval, then calls offered(); that open approval is what holds the rest. Builds
   * that stopped being shippable while held (shipped, archived, or no longer ready) are dropped here.
   */
  next(now: number, project?: string): BuildResult | undefined {
    if (this.blocker(now, project)) return undefined;
    for (const id of this.held()) {
      if (this.se.projectOf(id) !== project) continue;
      const r = this.se.result(id);
      const prior = this.se.shipped(id)?.status;
      if (r?.status === "ready" && r.diff_hash && !archived(this.db, id) && prior !== "shipped" && prior !== "rolled_back" && prior !== "refused") return r;
      this.offered(id);
    }
    return undefined;
  }

  /** "ready, offer queued (waiting for build #12)" for a held build, for code_changes' pages and ops. */
  heldText(id: string, now: number): string | undefined {
    if (!this.isHeld(id)) return undefined;
    const b = this.blocker(now, this.se.projectOf(id));
    return `ready, offer queued${b ? ` (${waitText(b)})` : ""}`;
  }

  /**
   * At startup: builds left "building" while no builder runs were killed (a ship stops the
   * builder; so does a reboot). Marks each interrupted and returns them, once each. Only Mormo's own:
   * an app's builder doesn't stop when Mormo restarts, and it closes what it left itself.
   */
  interruptedAtStart(builderLive: boolean, now: number): string[] {
    if (builderLive) return [];
    const out: string[] = [];
    for (const j of this.se.jobs()) {
      if (j.project !== undefined || j.status !== "building" || kvGet(this.db, `selfedit.timed_out.${j.id}`) || interrupted(this.db, j.id)) continue;
      kvSet(this.db, `selfedit.interrupted.${j.id}`, String(now));
      out.push(j.id);
    }
    return out;
  }
}
