import { recordActivity } from "./activity.js";
import { kvGet, kvSet, tx, type DB } from "./db.js";
import type { Actions } from "./agent/actions.js";
import type { SelfEdit } from "./selfedit.js";
import { archived, interrupted, shipUnderWay } from "./shipqueue.js";
import type { ToolCtx, ToolDef } from "./tools/types.js";

// Archiving a self-edit the owner is done with: one that failed, or that is ready and won't ship.
// It's a mark beside the build and nothing more, so it can be taken off again; the page, diff and
// logs stay. While it's on, the build is out of the lists and can't ship, and Mormo doesn't offer
// to retry it. Only the owner's own tap on the review page (src/changes.ts) sets it or takes it off.

type SE = Pick<SelfEdit, "result" | "shipped" | "currentShip" | "approval" | "projectOf" | "label">;

/** Whether a build can be archived: it failed, or is ready and unshipped, and nothing is running for it. */
export function canArchive(db: DB, se: SE, id: string, now: number): boolean {
  if (archived(db, id) || shipUnderWay(se, id, now)) return false;
  const ship = se.shipped(id);
  if (ship) return ship.status !== "shipped";
  const status = se.result(id)?.status;
  // A build that was given up on still says "building".
  if (status === "building") return !!kvGet(db, `selfedit.timed_out.${id}`) || interrupted(db, id);
  return status === "ready" || status === "failed" || status === "refused";
}

/** A package update waiting to ship by itself (src/autoship.ts) doesn't, once it's archived. Asked again right before each such ship. */
export function dropArchivedUpdate(db: DB): void {
  const w = JSON.parse(kvGet(db, "autoship.waiting") ?? "null") as { id: string } | null;
  if (w && archived(db, w.id)) kvSet(db, "autoship.waiting", "null");
}

function record(db: DB, se: SE, id: string, what: "archived" | "unarchived", now: number): void {
  const title = (JSON.parse(kvGet(db, `selfedit.job.${id}`) ?? "{}") as { title?: string }).title ?? "";
  recordActivity(db, { at: now, type: what === "archived" ? "code_archive" : "code_unarchive", summary: `${se.label(id)} ${what}${title ? `: ${title}` : ""}`, outcome: "auto", detail: "no approval needed: the owner did it in the app", links: [{ label: `self-edit #${id}`, change: id }] });
}

/**
 * Archive a build, and close what Mormo was asking about it: an open approval to ship it or to
 * retry it, and a ship offer still in the queue. False when its state doesn't allow it.
 */
export function archive(db: DB, se: SE, actions: Pick<Actions, "withdraw">, id: string, now: number): boolean {
  if (!canArchive(db, se, id, now)) return false;
  tx(db, () => {
    kvSet(db, `selfedit.archived.${id}`, String(now));
    kvSet(db, `selfedit.offer_queued.${id}`, "");
    dropArchivedUpdate(db);
    actions.withdraw((a) => {
      const i = a.input as { id?: unknown; retry_of?: unknown };
      return (a.tool === "code_ship" && i.id === id) || (a.tool === "code_change_request" && i.retry_of === id);
    }, "archive", now);
    record(db, se, id, "archived", now);
  });
  return true;
}

/** Take the mark off. Nothing is offered again by itself: a ready build ships when the owner asks. */
export function unarchive(db: DB, se: SE, id: string, now: number): boolean {
  if (!archived(db, id)) return false;
  tx(db, () => {
    kvSet(db, `selfedit.archived.${id}`, "");
    record(db, se, id, "unarchived", now);
  });
  return true;
}

/**
 * code_ship refuses an archived build, both when asking and when running an approval, and
 * code_changes says which ones are archived. Wrapped here because the self-edit tools themselves
 * are off limits to self-edits; every other tool passes through unchanged.
 */
export function guardArchived(def: ToolDef): ToolDef {
  if (def.name === "code_ship") {
    const check = (i: unknown, ctx: ToolCtx) => {
      const id = (i as { id?: string }).id ?? "";
      if (archived(ctx.db, id)) throw new Error(`build #${id} is archived, so it can't ship; the owner can unarchive it on its review page first`);
    };
    return {
      ...def,
      needsApproval: async (i, ctx) => {
        check(i, ctx);
        return def.needsApproval ? def.needsApproval(i, ctx) : true;
      },
      run: async (i, ctx) => {
        check(i, ctx);
        return def.run(i, ctx);
      },
    };
  }
  if (def.name === "code_changes") {
    const mark = <T extends { id?: string; status?: string }>(b: T, db: DB) => (b.id && archived(db, b.id) ? { ...b, status: "archived", status_before: b.status } : b);
    return {
      ...def,
      description: `${def.description} One whose status is archived was put away by the owner on its review page: don't offer to ship or retry it.`,
      run: async (i, ctx) => {
        const out = (await def.run(i, ctx)) as { id?: string; status?: string }[] | { id?: string; status?: string; builds?: { id: string; status: string }[] };
        if (Array.isArray(out)) return out.map((b) => mark(b, ctx.db));
        return out.builds ? { ...out, builds: out.builds.map((b) => mark(b, ctx.db)) } : mark(out, ctx.db);
      },
    };
  }
  return def;
}
