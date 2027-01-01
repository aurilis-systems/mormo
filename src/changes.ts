import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { kvGet, kvSet, type DB } from "./db.js";
import { escapeHtml, renderMarkdown, type Pages } from "./pages.js";
import { buildLabel, depChanges, JOBS, sensitiveFiles, type BuildResult, type SelfEdit, type ShipStatus } from "./selfedit.js";
import { archived, interrupted, shipUnderWay } from "./shipqueue.js";
import { archive, canArchive, unarchive } from "./archive.js";
import type { Actions } from "./agent/actions.js";
import { sameSite } from "./app-page.js";
import { log } from "./log.js";
import { formatTime, localLabel, timeParts } from "./time.js";
import type { Card, CardField } from "./cards.js";
import * as ui from "./ui/index.js";
import type { AppFrame } from "./app-nav.js";
import { fontFaceCss } from "./brief-font.js";
import { web } from "./web.js";

// Review pages for self-edits, at a stable private link per edit (/changes/<id>) on the tailnet
// pages server. Each page is rendered from the job files when it's opened, so the same link
// shows the edit as it moves through queued → building → ready → shipping → shipped. Everything
// the builder wrote (summary, diff, file names, logs) is untrusted: escaped, never run, and
// the pages' CSP blocks scripts anyway. No JS: the unified/split toggle is a link, each button a form.

/** A build that doesn't say which step it's on is marked failed (timed out) after this long. */
export const BUILD_TIMEOUT_MS = 60 * 60_000;
/** The builder stops each step at its own limit; one still going this long after is stuck. */
const STEP_GRACE_MS = 5 * 60_000;
/** Whatever the steps say, no build takes this long. */
const BUILD_MAX_MS = 4 * 3600_000;

/** When to give up on a running build: soon after its step's limit, which a slow build never reaches. */
export function buildDeadline(r: Pick<BuildResult, "stage_at" | "stage_limit_s">, started: number): number {
  const at = ms(r.stage_at);
  return at && r.stage_limit_s ? Math.min(at + r.stage_limit_s * 1000 + STEP_GRACE_MS, started + BUILD_MAX_MS) : started + BUILD_TIMEOUT_MS;
}

/**
 * Whether watch() marked a build timed out. A builder that died never writes a final result,
 * so its result file says "building" forever: every page that shows builds asks this too.
 */
export const timedOut = (db: DB, id: string | number): boolean => !!kvGet(db, `selfedit.timed_out.${id}`);
/** Diff lines rendered per page; past that, files are listed with a link to the raw diff. */
const MAX_LINES = 15_000;
const LOGS = ["typecheck", "test", "test-main", "eval", "build", "ship-verify"] as const;
type LogName = (typeof LOGS)[number];

// The builder and shipper write times in seconds, Mormo in milliseconds.
const ms = (t: number | undefined) => (t === undefined ? undefined : t < 1e12 ? t * 1000 : t);

export interface DiffLine {
  kind: "ctx" | "add" | "del" | "hunk" | "note";
  text: string;
  old?: number;
  new?: number;
}

export interface DiffFile {
  path: string;
  change: "added" | "deleted" | "modified";
  added: number;
  removed: number;
  lines: DiffLine[];
}

/**
 * Split a git diff into files and numbered lines. Hunk lengths come from the @@ headers, so a
 * removed line that happens to read "--- x" or "diff --git" is still just a removed line.
 */
export function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let f: DiffFile | undefined;
  let oldN = 0;
  let newN = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of diff.split("\n")) {
    if (f && (oldLeft > 0 || newLeft > 0)) {
      const c = line[0];
      if (c === "+") {
        f.lines.push({ kind: "add", text: line.slice(1), new: newN++ });
        f.added++;
        newLeft--;
      } else if (c === "-") {
        f.lines.push({ kind: "del", text: line.slice(1), old: oldN++ });
        f.removed++;
        oldLeft--;
      } else if (c === "\\") {
        f.lines.push({ kind: "note", text: line });
      } else {
        f.lines.push({ kind: "ctx", text: line.slice(1), old: oldN++, new: newN++ });
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    const head = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line);
    if (head) {
      f = { path: head[2]!, change: "modified", added: 0, removed: 0, lines: [] };
      files.push(f);
      continue;
    }
    if (!f) continue;
    if (line.startsWith("new file mode")) f.change = "added";
    else if (line.startsWith("deleted file mode")) f.change = "deleted";
    else if (line[0] === "\\") f.lines.push({ kind: "note", text: line });
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (h) {
      oldN = Number(h[1]);
      oldLeft = h[2] === undefined ? 1 : Number(h[2]);
      newN = Number(h[3]);
      newLeft = h[4] === undefined ? 1 : Number(h[4]);
      f.lines.push({ kind: "hunk", text: line });
    }
  }
  return files;
}

/** Where an edit is, in the owner's words. */
export function stageOf(r: BuildResult | undefined, ship: ShipStatus | undefined, approved: boolean, queued: boolean, timedOut: boolean): string {
  if (ship) return { shipped: ship.push === "failed" ? "shipped, not on GitHub yet" : "shipped", rolled_back: "rolled back", failed: "ship failed", refused: "ship refused" }[ship.status];
  if (r?.status === "ready") return approved ? "shipping" : "ready";
  if (r?.status === "building") return timedOut ? "failed (timed out)" : "building";
  if (r) return { failed: "failed", refused: "refused", no_change: "no change" }[r.status];
  return queued ? "queued" : "unknown";
}

/** "tests 90/90": passed from the result, the total from the test log's own count. */
export function testsText(r: BuildResult, testLog: string): string {
  const total = [...testLog.matchAll(/^(?:# |ℹ )tests (\d+)/gm)].pop()?.[1];
  if (r.tests_passed && total) return `tests ${r.tests_passed}/${total}`;
  if (r.tests_passed) return `tests ${r.tests} (${r.tests_passed} passed)`;
  return `tests ${r.tests ?? "not run"}`;
}

/** The behaviour suite in a few words, and why it didn't run when it didn't. */
export function evalsText(r: BuildResult): { short: string; why?: string } {
  if (r.evals === "pass") return { short: "behaviour suite passed" };
  if (r.evals === "fail") return { short: "behaviour suite failed" };
  if (!r.evals) return { short: "behaviour suite not run", why: "the build stopped before the checks" };
  const why = r.typecheck === "fail" || r.tests === "fail" ? "the typecheck or tests failed first" : "nothing under src/agent or src/tools changed";
  return { short: "behaviour suite not run", why };
}

/** "Self-edit #57 ready: PWA chat formatting", the title left off when there is none. */
const named = (id: string, what: string, title: string, app?: string) => `${buildLabel(id, app)} ${what}${title.trim() ? `: ${title.trim()}` : ""}`;

/** The verification fields a self-edit card keeps: the build's commit and the diff_hash a ship is pinned to. */
function hashes(r: BuildResult | undefined): CardField[] {
  return [
    ...(r?.commit ? [{ label: "Commit", value: r.commit }] : []),
    ...(r?.diff_hash ? [{ label: "diff_hash", value: r.diff_hash }] : []),
  ];
}

/** A card's one link: a label that says where it goes (the card already names the edit), never a bare URL. */
const review = (_id: string, link: string) => ({ href: link, label: "Full review" });

/**
 * The card sent when a build finishes. Never the builder's summary, file list or test counts:
 * those are on the review page it links to.
 */
export function buildCard(r: BuildResult, title: string, link: string, now: number, app?: string): Card {
  const at = ms(r.finished_at) ?? now;
  const base = { kind: buildLabel(r.id, app), at, fields: hashes(r), link: review(r.id, link) };
  if (r.status === "no_change") return { ...base, title: named(r.id, "made no change", title, app), status: "no change", summary: "Nothing to ship: the builder made no changes." };
  if (r.status === "refused") return { ...base, title: named(r.id, "refused", title, app), status: "refused", summary: "It touched protected files, so it can't ship; the review page lists them." };
  const ev = evalsText(r);
  if (r.status === "ready") return { ...base, title: named(r.id, "ready", title, app), status: "ready", summary: app === undefined ? `Typecheck and tests passed; ${ev.short}.` : "All its checks passed." };
  const failed = [r.typecheck === "fail" && "typecheck", r.tests === "fail" && "tests", r.evals === "fail" && "behaviour suite", r.build === "fail" && "build"].filter(Boolean).join(", ");
  return { ...base, title: named(r.id, "failed", title, app), status: r.stage ? `failed at ${r.stage}` : "failed", summary: failed ? `Failed: ${failed}${r.hung ? ` (${r.hung === "tests" ? "the tests" : "the behaviour suite"} never finished)` : ""}. The logs are on the review page.` : "The build stopped before its checks finished. The logs are on the review page." };
}

/** The card sent with a ship outcome. The shipper's detail is cut to its first line; the rest is on the page. */
export function shipCard(s: ShipStatus, title: string, link: string, r?: BuildResult, app?: string): Card {
  const status = { shipped: s.push === "failed" ? "push failed" : "shipped", rolled_back: "rolled back", failed: "ship failed", refused: "ship refused" }[s.status];
  const detail = (s.detail ?? "").split("\n")[0]!.trim().slice(0, 260);
  const summary =
    app !== undefined && s.status === "shipped" ? `${detail[0]?.toUpperCase() ?? ""}${detail.slice(1)}.`
    : s.push === "failed" ? `Mormo is running it. ${detail[0]?.toUpperCase()}${detail.slice(1)}` : s.status === "shipped" ? "Deployed; Mormo is running it." : s.status === "rolled_back" ? `Unhealthy after deploy, so the previous version is back${detail ? `: ${detail}` : "."}` : detail || "The shipper gave no reason; see the review page.";
  return { title: named(s.id, status, title, app), kind: buildLabel(s.id, app), status, summary, at: ms(s.at), fields: hashes(r), link: review(s.id, link) };
}

/**
 * The edit a rebuild replaces, from its title: "Rebuild #25 on main", "Retry #14: …", "Rebase
 * audit #35 on main". That's how rebuilds are named, and nothing else records the link.
 */
export function rebuildOf(title: string): string | undefined {
  return /^(?:rebuild|retry|redo|rebase)\b[^#:]{0,40}#(\d+)\b/i.exec(title.trim())?.[1];
}

/** A retry by its title alone, for edits from before the link was stored: "Retry #14: …", "News (retry of #14)". */
const retryTitled = (title: string) => (/^retry\b[^#:]{0,40}#(\d+)\b/i.exec(title.trim()) ?? /\bretry of #(\d+)\b/i.exec(title))?.[1];

/** Store that one self-edit retries another: written as the retry is queued (linkRetries in src/diagnose.ts). */
export function setRetryOf(db: DB, id: string, of: string): void {
  kvSet(db, `selfedit.retry_of.${id}`, of);
}

/** The edit a queued retry was stored as retrying. */
export const storedRetryOf = (db: DB, id: string): string | undefined => kvGet(db, `selfedit.retry_of.${id}`);

/** A failure's diagnosis as the review page shows it. Names in it come from logs, so it's escaped there like the rest. */
export interface SavedDiagnosis {
  /** Which failure it's of (outcomeKey): an edit that fails again later gets its own. */
  outcome: string;
  at: number;
  what: string;
  cause: string;
  guess: boolean;
  evidence: string[];
  /** What went out as an approval, in words: "retry", "fix for main". */
  proposed?: string;
  /** Why nothing was proposed. */
  stopped?: string;
}

/** Which failure of an edit this is: its build's, or one particular ship's. */
export const outcomeKey = (ship: ShipStatus | undefined): string => (ship ? `ship.${ship.at}` : "build");

export function saveDiagnosis(db: DB, id: string, d: SavedDiagnosis): void {
  kvSet(db, `selfedit.diagnosis.${id}`, JSON.stringify(d));
}

/** Why a build or ship failed, in a sentence, from what the builder and shipper stored; undefined when neither failed. */
export function failureReason(r: BuildResult | undefined, ship: ShipStatus | undefined, state: { timedOut: boolean; interrupted: boolean }): string | undefined {
  const line = (s: unknown) => String(s ?? "").split("\n")[0]!.trim().slice(0, 260).replace(/\.$/, "");
  if (ship) {
    if (ship.status === "shipped") return undefined;
    const what = { failed: "The ship failed", rolled_back: "The ship was rolled back", refused: "The ship was refused" }[ship.status];
    const why = line(ship.detail);
    return why ? `${what}: ${why}.` : `${what}, and no reason was stored.`;
  }
  const step = line(r?.stage);
  if (r?.status === "building") {
    if (state.timedOut) return `The build timed out${step ? ` on "${step}"` : ""}.`;
    return state.interrupted ? "The build was interrupted: Mormo restarted while it was running." : undefined;
  }
  if (r?.status !== "failed") return undefined;
  const checks = [r.typecheck === "fail" && "the typecheck", r.tests === "fail" && "the tests", r.evals === "fail" && "the behaviour suite (evals)", r.build === "fail" && "the build command"].filter(Boolean);
  const hung = r.hung ? `; ${r.hung === "tests" ? "the tests" : "the evals"} hit their time limit` : "";
  if (checks.length) return `The build failed: ${checks.join(" and ")} didn't pass${hung}.`;
  if (hung) return `The build failed${hung}.`;
  return step ? `The build failed at this step: ${step}.` : "The build failed, and no reason was stored.";
}

/** The build on its own, without the ship stage folded in (the index shows both). */
export function buildStatus(r: BuildResult | undefined, queued: boolean, timedOut: boolean): string {
  if (r?.status === "building") return timedOut ? "timed out" : "building";
  if (r) return r.status.replace("_", " ");
  return queued ? "queued" : "unknown";
}

/** What shipping did: the shipper's outcome, or where it stands without one. */
export function shipOutcome(ship: ShipStatus | undefined, approved: boolean): string {
  if (ship) return { shipped: ship.push === "failed" ? "shipped, not on GitHub yet" : "shipped", rolled_back: "rolled back", failed: "failed", refused: "refused" }[ship.status];
  return approved ? "shipping" : "not shipped";
}

// Links within the pages server go out as paths: the page is already on the right host.
const rel = (url: string) => url.replace(/^https?:\/\/[^/]+/, "");

/** Self-edits to a page of the list. */
const INDEX_PAGE = 50;

export class Changes {
  constructor(
    private se: SelfEdit,
    private db: DB,
    private pages: Pick<Pages, "signedLink" | "checkSigned">,
    private tz: string,
    private dir = JOBS,
    /** "ready, offer queued (waiting for build #12)" while a ready build's ship offer is held (src/shipqueue.ts). */
    private heldText: (id: string) => string | undefined = () => undefined,
  ) {}

  /**
   * The owner's app (src/app.ts) opens these pages too, with its session instead of a signed key,
   * and shows them in its nav. `session` must be the app's own check: the owner's live session on
   * the private host. Portal users never get here (the portal guard refuses /changes).
   */
  private app?: Pick<AppFrame, "session" | "nav">;
  useApp(app: Pick<AppFrame, "session" | "nav">): void {
    this.app = app;
  }

  /**
   * What the Diagnose button runs: the same diagnosis a failure gets by itself (src/diagnose.ts),
   * sent to the chat. It can propose a retry, never approve, build or ship one.
   */
  private diagnoser?: (id: string) => Promise<void>;
  useDiagnoser(run: (id: string) => Promise<void>): void {
    this.diagnoser = run;
  }

  /** The ones running now. Only in memory: a restart ends them too. */
  private diagnosing = new Set<string>();

  /** What the Archive button needs: the approvals it closes, and how the model is told. */
  private archiver?: { actions: Pick<Actions, "withdraw">; tell: (event: string) => void };
  useArchiver(actions: Pick<Actions, "withdraw">, tell: (event: string) => void): void {
    this.archiver = { actions, tell };
  }

  /** Archive or Unarchive was tapped. From a page left open until the state changed, it does nothing. */
  private setArchived(id: string, on: boolean): void {
    if (!this.archiver) return;
    const { actions, tell } = this.archiver;
    if (!(on ? archive(this.db, this.se, actions, id, Date.now()) : unarchive(this.db, this.se, id, Date.now()))) return;
    tell(`The owner ${on ? "archived" : "unarchived"} ${this.se.label(id)} on its review page${on ? ": it can't ship, and any approval to ship or retry it is closed. Don't offer to ship or retry it while it's archived." : "; it can ship or be retried again if they ask."}`);
  }

  /** When an edit failed or was refused (0 when the time isn't on record); undefined if it wasn't. */
  private failedAt(id: string): number | undefined {
    const ship = this.se.shipped(id);
    if (ship) return ship.status === "shipped" ? undefined : (ms(ship.at) ?? 0);
    const r = this.se.result(id);
    if (r?.status === "failed" || r?.status === "refused") return ms(r.finished_at) ?? 0;
    if (r?.status !== "building") return undefined;
    return Number(kvGet(this.db, `selfedit.timed_out.${id}`) || kvGet(this.db, `selfedit.interrupted.${id}`)) || undefined;
  }

  /**
   * Each retry, with the edit it retries, oldest first. The stored link decides. Without one, only a
   * title that says so, or the same title again after the earlier one failed. A retry is always the
   * later of the two, so a chain can't loop.
   */
  private retries(): Map<string, string> {
    const key = "selfedit.superseded.";
    const replaced = new Map((this.db.prepare("SELECT key, value FROM kv WHERE key LIKE ?").all(`${key}%`) as { key: string; value: string }[]).map((r) => [r.value, r.key.slice(key.length)]));
    const last = new Map<string, string>();
    const out = new Map<string, string>();
    for (const id of this.ids().reverse()) {
      const { title = "", project = "", queued_at } = this.meta(id);
      const same = JSON.stringify([project, title.trim()]);
      let of = storedRetryOf(this.db, id) ?? replaced.get(id) ?? retryTitled(title);
      const before = title.trim() ? last.get(same) : undefined;
      if (!of && before) {
        const at = this.failedAt(before);
        if (at !== undefined && at <= (queued_at ?? Infinity)) of = before;
      }
      if (of && Number(of) < Number(id)) out.set(id, of);
      last.set(same, id);
    }
    return out;
  }

  /** Shipped edits by app and title. */
  private shippedTitles(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const id of this.ids()) {
      const { title = "", project = "" } = this.meta(id);
      if (!title.trim() || this.se.shipped(id)?.status !== "shipped") continue;
      const key = JSON.stringify([project, title.trim()]);
      out.set(key, [...(out.get(key) ?? []), id]);
    }
    return out;
  }

  /**
   * The later edit that took the place of one that failed, or is ready and never shipped: a retry
   * (through retries of its retries), or one of the same title that shipped. One that shipped
   * comes before a newer one that hasn't, because then there's nothing left to do.
   */
  private replacedBy(id: string, retries = this.retries(), shipped = this.shippedTitles()): string | undefined {
    if (this.failedAt(id) === undefined && (this.se.result(id)?.status !== "ready" || this.se.shipped(id) || shipUnderWay(this.se, id, Date.now()))) return undefined;
    const line = new Set([id]);
    for (const [retry, of] of retries) if (line.has(of)) line.add(retry);
    line.delete(id);
    const newest = (ids: Iterable<string>) => [...ids].sort((a, b) => Number(b) - Number(a))[0];
    const { title = "", project = "" } = this.meta(id);
    const same = (shipped.get(JSON.stringify([project, title.trim()])) ?? []).filter((i) => Number(i) > Number(id));
    return newest([...same, ...[...line].filter((i) => this.se.shipped(i)?.status === "shipped")]) ?? newest(line);
  }

  /** The diagnosis of the failure the page shows, if it has had one. */
  private diagnosis(id: string): SavedDiagnosis | undefined {
    const d = JSON.parse(kvGet(this.db, `selfedit.diagnosis.${id}`) ?? "null") as SavedDiagnosis | null;
    return d && this.failedAt(id) !== undefined && d.outcome === outcomeKey(this.se.shipped(id)) ? d : undefined;
  }

  /** Whether the button has something to do. A refusal says why itself, and a replaced edit is already dealt with. */
  private canDiagnose(id: string): boolean {
    const refused = (this.se.shipped(id) ?? this.se.result(id))?.status === "refused";
    return !!this.diagnoser && !refused && !archived(this.db, id) && this.failedAt(id) !== undefined && !this.replacedBy(id) && !this.rebuiltBy(id).length && !this.diagnosis(id);
  }

  /** The button was tapped. Another tap while it runs, or from a page left open after, does nothing. */
  private startDiagnosis(id: string): void {
    if (this.diagnosing.has(id) || !this.canDiagnose(id)) return;
    this.diagnosing.add(id);
    void this.diagnoser!(id)
      .catch((e) => log.error("changes: diagnosis failed", { id, error: String(e) }))
      .finally(() => this.diagnosing.delete(id));
  }

  /** What the owner can do with an edit, in one row of the app's buttons. Only for the owner's session. */
  private actionsHtml(id: string): string {
    const button = (action: string, label: string) => `<form method="post" action="/changes/${id}/${action}"><button type="submit" class="btn">${label}</button></form>`;
    const buttons = [
      this.canDiagnose(id) && !this.diagnosing.has(id) ? button("diagnose", "Diagnose") : "",
      this.archiver && canArchive(this.db, this.se, id, Date.now()) ? button("archive", "Archive") : "",
      this.archiver && archived(this.db, id) ? button("unarchive", "Unarchive") : "",
    ].filter(Boolean);
    return buttons.length ? `<div class="acts">${buttons.join("")}</div>` : "";
  }

  /** The diagnosis, or that one is running. */
  private diagnosisHtml(id: string, replaced: boolean): string {
    const d = this.diagnosis(id);
    if (d) {
      const retry = d.proposed ? `a ${d.proposed} was proposed in chat; it starts only if you approve it` : d.stopped ? `none proposed: ${d.stopped}` : "";
      return ui.kv([
        ["diagnosis", escapeHtml(`${d.what}. Likely cause: ${d.cause}${d.guess ? " (a guess)" : ""}.`)],
        ...d.evidence.map((e): [string, string] => ["evidence", escapeHtml(e)]),
        ["retry", !replaced && escapeHtml(retry)],
        ["diagnosed", this.when(d.at)],
      ]);
    }
    return this.diagnosing.has(id) ? "<p>Diagnosing. The answer comes in chat and here.</p>" : "";
  }

  /** A time in the owner's format, which wraps only between its UTC and local halves. */
  private when(t: number): string {
    return formatTime(t, this.tz).split(/ (?=\()/).map((half) => `<span class="nw">${escapeHtml(half)}</span>`).join(" ");
  }

  /** Each step and when, as a table: the zones once in the header, and the date only where it changes, so a row fits a phone. */
  private timeline(times: [label: string, at: number | undefined][]): string {
    let day = "";
    const rows = times.flatMap(([label, at]) => {
      if (!label || !at) return [];
      const { date, utc, local } = timeParts(at, this.tz);
      const first = date !== day;
      day = date;
      return [[escapeHtml(label), `${first ? `${date} ` : ""}${utc}`, ...(local ? [local] : [])]];
    });
    return rows.length ? `<div class="times">${ui.table(["", "UTC", ...(rows[0]!.length > 2 ? [`${localLabel(this.tz)}, local`] : [])], rows, { right: [1, 2] })}</div>` : "";
  }

  /** The signed link, for Signal and anywhere without the app's session. */
  link(id: string): string {
    return this.pages.signedLink(`/changes/${id}`);
  }

  /** The review page's path in the app: no key, the session opens it. */
  appLink(id: string): string {
    return `/changes/${id}`;
  }

  indexLink(): string {
    return this.pages.signedLink("/changes");
  }

  /** Where an edit's page is, from a page opened by signed key (links signed) or in the app (plain paths). */
  private href(id: string, app: boolean): string {
    return app ? this.appLink(id) : rel(this.link(id));
  }

  /** Later edits whose titles say they rebuild or retry this one. */
  private rebuiltBy(id: string): string[] {
    return this.ids().filter((i) => i !== id && rebuildOf(this.meta(i).title ?? "") === id).reverse();
  }

  private meta(id: string): { title?: string; request?: string; queued_at?: number; project?: string } {
    try {
      return JSON.parse(kvGet(this.db, `selfedit.job.${id}`) ?? "{}");
    } catch {
      return {};
    }
  }

  /** Every self-edit Mormo queued, newest first. */
  ids(): string[] {
    return (this.db.prepare("SELECT key FROM kv WHERE key LIKE 'selfedit.job.%'").all() as { key: string }[]).map((r) => r.key.slice(13)).filter((id) => /^\d+$/.test(id)).sort((a, b) => Number(b) - Number(a));
  }

  // Written by Mormo itself when the owner approves (SelfEdit.approve), so read directly.
  private approvedAt(id: string): number | undefined {
    const f = join(this.se.projectOf(id) === undefined ? this.dir : this.se.folder(this.se.projectOf(id)), "approved", `${id}.json`);
    if (!existsSync(f)) return undefined;
    try {
      return (JSON.parse(readFileSync(f, "utf8")) as { approved_at?: number }).approved_at;
    } catch {
      return undefined;
    }
  }

  stage(id: string): string {
    const s = stageOf(this.se.result(id), this.se.shipped(id), this.approvedAt(id) !== undefined, this.se.queued().includes(id), !!kvGet(this.db, `selfedit.timed_out.${id}`));
    // Found dead at startup: its result file still says building, and always will.
    if (s === "building" && interrupted(this.db, id)) return "interrupted";
    return s === "ready" ? (this.heldText(id) ?? s) : s;
  }

  /**
   * Called on each poll: note when a build is first seen building (the builder's final result
   * doesn't keep its start time), and mark builds stuck past the timeout. Returns the newly
   * timed-out ones, once each. Mormo can't stop the builder (another user); a build that does
   * finish later still reports normally.
   */
  watch(now: number): string[] {
    const out: string[] = [];
    for (const id of this.ids().slice(0, 30)) {
      const r = this.se.result(id);
      if (r?.status !== "building") continue;
      const startedKey = `selfedit.started.${id}`;
      if (!kvGet(this.db, startedKey)) kvSet(this.db, startedKey, String(ms(r.started_at) ?? now));
      const started = Number(kvGet(this.db, startedKey));
      if (now > buildDeadline(r, started) && !kvGet(this.db, `selfedit.timed_out.${id}`)) {
        kvSet(this.db, `selfedit.timed_out.${id}`, String(now));
        out.push(id);
      }
    }
    return out;
  }

  timeoutCard(id: string, now: number): Card {
    const r = this.se.result(id);
    return {
      title: named(id, "timed out", this.meta(id).title ?? "", this.se.appOf(id)?.title),
      kind: this.se.label(id),
      status: "failed",
      summary: r?.stage && r.stage_limit_s ? `Stuck on "${r.stage.slice(0, 60)}", past that step's ${Math.round(r.stage_limit_s / 60)}-minute limit, so it's marked failed.` : `Still building after ${BUILD_TIMEOUT_MS / 60_000} minutes, so it's marked failed.`,
      at: now,
      link: review(id, this.link(id)),
    };
  }

  /**
   * The review page for one edit: everything about it on one page, in the order the owner reads
   * it. `k` is the signed key it was opened with, kept on its links; undefined when the app's
   * session opened it, so its links are plain paths and it wears the app's nav.
   */
  page(id: string, k: string | undefined, split = false): string {
    const app = k === undefined;
    const meta = this.meta(id);
    const ofApp = this.se.appOf(id);
    const r = this.se.result(id);
    const ship = this.se.shipped(id);
    const approvedAt = this.approvedAt(id);
    const stage = this.stage(id);
    const diff = r && r.status !== "building" ? this.se.diff(id) : "";
    const files = parseDiff(diff);
    const q = (extra = "") => (app ? (extra ? `?${extra.slice(1)}` : "") : `?k=${encodeURIComponent(k)}${extra}`);
    const startedAt = ms(r?.started_at) ?? (Number(kvGet(this.db, `selfedit.started.${id}`)) || undefined);
    const finishedAt = ms(r?.finished_at);
    const timedOutAt = Number(kvGet(this.db, `selfedit.timed_out.${id}`)) || undefined;

    const times: [string, number | undefined][] = [
      ["queued", meta.queued_at],
      ["building", startedAt],
      ...(timedOutAt && r?.status === "building" ? ([["timed out", timedOutAt]] as [string, number][]) : []),
      [r?.status === "ready" ? "ready" : (r?.status ?? "").replace("_", " "), r && r.status !== "building" ? finishedAt : undefined],
      ["shipping", ms(approvedAt)],
      [ship ? ship.status.replace("_", " ") : "", ms(ship?.at)],
    ];

    const sens = sensitiveFiles(files.map((f) => f.path), diff, !!ofApp);
    const deps = depChanges(diff);
    const forbidden = r?.status === "refused" && Array.isArray(r.forbidden) ? r.forbidden.map(String) : [];
    const logRow = (name: LogName, text: string, detail?: string): ui.RowItem => ({ title: escapeHtml(text), meta: "log →", detail, href: `/changes/${id}/log/${name}${q()}` });
    const ev = r ? evalsText(r) : undefined;
    const checks = r && r.status !== "building" && r.status !== "no_change"
      ? ui.rows([
          // An app needn't have one.
          ...(ofApp && r.typecheck === "skipped" ? [] : [logRow("typecheck", `typecheck ${r.typecheck ?? "not run"}`)]),
          logRow("test", testsText(r, this.se.log(id, "test"))),
          ...(r.main_tests ? [logRow("test-main", `the same tests on main, without the change: ${r.main_tests}`)] : []),
          // Only Mormo has a behaviour suite.
          ...(ofApp ? (r.build ? [logRow("build", `build ${r.build}`)] : []) : [logRow("eval", ev!.short, ev!.why ? escapeHtml(ev!.why) : undefined)]),
          ...(ship ? [logRow("ship-verify", "shipper's re-check")] : []),
        ])
      : ui.empty("Not built yet.");
    const mins = (from: number | undefined, to: number | undefined) => (from && to && to >= from ? `${Math.max(1, Math.round((to - from) / 60_000))} min` : "");
    const buildTime = mins(startedAt, finishedAt);
    const shipTime = mins(ms(approvedAt), ms(ship?.at));

    const plusMinus = (a: number, d: number) => `+${a} −${d}`;
    // Every file, none cut: what kind of change, its counts, and in words whether it's protected or safety-critical.
    const filesList = ui.rows(
      files.map((f, i) => ({
        title: `<code>${escapeHtml(f.path)}</code>`,
        meta: [f.change !== "modified" ? f.change : "", plusMinus(f.added, f.removed), forbidden.includes(f.path) ? "<b>protected: refused</b>" : "", sens.includes(f.path) ? "<b>safety-critical</b>" : ""].filter(Boolean).join(" · "),
        href: `#f${i}`,
      })),
    );

    let budget = MAX_LINES;
    const sections = files.map((f, i) => {
      const body = budget >= f.lines.length ? (split ? splitRows(f.lines) : unifiedRows(f.lines)) : "";
      budget -= f.lines.length;
      return `<section id="f${i}"><h3><code>${escapeHtml(f.path)}</code> <span class="meta">${plusMinus(f.added, f.removed)}</span></h3>${body ? `<div class="code"><table class="${split ? "split" : "unified"}">${body}</table></div>` : `<p class="meta">Too long to show here; see the <a href="/changes/${id}/diff${q()}">raw diff</a>.</p>`}</section>`;
    });

    const total = files.reduce((a, f) => [a[0]! + f.added, a[1]! + f.removed], [0, 0]);
    const sec = (key: string, label: string, html: string, extra = "") => `<section id="${key}">${ui.heading(label, extra)}${html}</section>`;
    const retries = this.retries();
    const retryOf = retries.get(id) ?? retryTitled(meta.title ?? "");
    const of = rebuildOf(meta.title ?? "");
    const replaced = this.replacedBy(id, retries);
    const by = replaced ? [] : this.rebuiltBy(id);
    const reason = failureReason(r, ship, { timedOut: !!timedOutAt, interrupted: interrupted(this.db, id) });
    const superseded = kvGet(this.db, `selfedit.superseded.${id}`);
    const related = [
      retryOf ? `Retry of ${this.ref(retryOf, app)}` : of ? `rebuilds ${this.ref(of, app)}` : "",
      by.length ? `rebuilt or retried as ${by.map((b) => this.ref(b, app)).join(", ")}` : "",
      superseded && !replaced && !by.includes(superseded) ? `superseded by ${this.ref(superseded, app)}` : "",
    ].filter(Boolean);
    const away = archived(this.db, id);
    // These stand out while the owner may still be asked to ship this diff; after that they're only facts.
    const toApprove = r?.status === "ready" && (!ship || ship.status === "failed") && !away && !replaced && !shipUnderWay(this.se, id, Date.now());
    const notes = [
      sens.length ? `<p><b>Safety-critical:</b> ${sens.map(escapeHtml).join(", ")}${toApprove ? ". Read these parts of the diff before approving." : ""}</p>` : "",
      deps.length ? `<p><b>Dependencies:</b> ${deps.map(escapeHtml).join(", ")}</p>` : "",
    ].join("");
    const shipLine = ship ? `${shipOutcome(ship, true)}${ship.detail ? `: ${ship.detail}` : ""}` : approvedAt ? "Shipping now." : "Not shipped yet.";
    const parts: [key: string, label: string, html: string][] = [
      ["brief", "Brief", `<p class="meta">As you approved it.</p><blockquote class="brief">${escapeHtml(meta.request ?? "")}</blockquote>`],
      ["summary", "Builder's summary and analysis", r?.summary ? `<p class="meta">Written by the builder, unverified; the diff is what counts.</p><div class="summary">${renderMarkdown(r.summary.slice(0, 20_000))}</div>` : ui.empty(r?.status === "building" || !r ? "Not written yet: the build hasn't finished." : "The builder wrote no summary.")],
      ["checks", "Checks", `<p class="meta">Builder-reported; the shipper re-runs them before deploying.</p>${checks}`],
      [
        "outcome",
        "Outcome",
        ui.kv([
          ["ship", escapeHtml(shipLine)],
          ["commit", r?.commit ? `<code>${escapeHtml(r.commit)}</code>` : ""],
          ["diff_hash", r?.diff_hash ? `<code>${escapeHtml(r.diff_hash)}</code>` : ""],
          ["cost", r?.cost_usd !== undefined ? `<span class="mono">$${r.cost_usd.toFixed(2)}</span>` : ""],
          ["build time", buildTime && `<span class="mono">${buildTime}</span>`],
          ["ship time", shipTime && `<span class="mono">${shipTime}</span>`],
        ]),
      ],
      ["files", "Files", files.length ? filesList : ui.empty(r?.status === "building" || !r ? "Not built yet." : "No files changed.")],
      [
        "diff",
        "Diff",
        files.length
          ? `<p>${ui.links([{ label: "unified", href: `/changes/${id}${q()}`, current: !split }, { label: "split", href: q("&view=split"), current: split }, { label: "raw", href: `/changes/${id}/diff${q()}` }])}</p>${sections.join("")}`
          : ui.empty("No diff yet."),
      ],
    ];
    const body = [
      `<p>Status: <b>${away ? "archived" : tone(stage, escapeHtml(stage))}</b>${away ? ` <span class="meta">(was: ${escapeHtml(stage)})</span>` : ""}</p>`,
      reason ? `<p>${escapeHtml(reason)}</p>` : "",
      replaced ? `<p>Replaced by ${this.ref(replaced, app)}, ${tone(this.stage(replaced), escapeHtml(this.stage(replaced)))}</p>` : "",
      app ? this.actionsHtml(id) : "",
      this.diagnosisHtml(id, !!replaced),
      forbidden.length ? `<p><b>Refused: it touched protected files, so it can't ship: ${forbidden.map(escapeHtml).join(", ")}.</b></p>` : "",
      notes ? `<div class="${toApprove ? "flags" : "flags meta"}">${notes}</div>` : "",
      related.length ? `<p class="meta">${related.join(" · ")}</p>` : "",
      this.timeline(times),
      `<p class="meta jumps">${parts.map(([key, label]) => `<a href="#${key}">${escapeHtml(label)}</a>`).join(" ")}</p>`,
      ...parts.map(([key, label, html]) => sec(key, label, html, key === "files" && files.length ? `${files.length} file${files.length === 1 ? "" : "s"} ${plusMinus(total[0]!, total[1]!)}` : "")),
    ];
    return this.shell(`${this.se.label(id)}${meta.title?.trim() ? `: ${meta.title.trim()}` : ""}`, body.filter(Boolean).join("\n"), this.nav(id, app), app, this.diagnosing.has(id) ? 5 : undefined);
  }

  /** "#25", linked to its page when Mormo knows that edit. */
  private ref(id: string, app: boolean, text = `#${id}`): string {
    return this.meta(id).title !== undefined ? `<a href="${escapeHtml(this.href(id, app))}">${escapeHtml(text)}</a>` : escapeHtml(text);
  }

  /** Top of a review page: back to the index, then the older and newer edits. */
  private nav(id: string, app: boolean): string {
    const ids = this.ids();
    const i = ids.indexOf(id);
    // ids() is newest first, so the older edit comes after this one.
    const older = i >= 0 ? ids[i + 1] : undefined;
    const newer = i > 0 ? ids[i - 1] : undefined;
    return [
      `<a href="${escapeHtml(app ? "/changes" : rel(this.indexLink()))}">← ${this.se.projects().length ? "builds" : "self-edits"}</a>`,
      older || newer ? `<span class="pn">${older ? this.ref(older, app, `‹ #${older}`) : ""}${older && newer ? " · " : ""}${newer ? this.ref(newer, app, `#${newer} ›`) : ""}</span>` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }

  /** A page in the self-edits frame: the app's nav when the session opened it, else the plain top line. */
  private shell(title: string, body: string, nav: string, app: boolean, refresh?: number): string {
    // The buttons are the app's own (.btn), and only its session gets them.
    const css = (app ? fontFaceCss() + web("cards.css") : "") + CSS;
    const top = nav ? `<p class="edits-nav">${nav}</p>` : "";
    return app && this.app
      ? ui.page({ title: `${title} · Mormo`, h1: title, nav: this.app.nav("ops", "builds"), css, refresh, body: top + body })
      : ui.page({ title, kicker: "self-edits", css, refresh, body: top + body });
  }

  /**
   * Every self-edit, newest first: one item each, the title linked to its review page, build and
   * ship as plain words, and the queued date, cost and the edit it rebuilds on the line below.
   * Archived ones have a list of their own.
   */
  index(app = false, page = 1, away = false): string {
    const queued = this.se.queued();
    const apps = new Map(this.se.projects().map((a) => [a.name, a.title]));
    const all = this.ids();
    const ids = all.filter((id) => archived(this.db, id) === away);
    const pages = Math.max(1, Math.ceil(ids.length / INDEX_PAGE));
    const at = Math.min(pages, Math.max(1, page));
    const retries = this.retries();
    const shippedTitles = this.shippedTitles();
    const items = ids.slice((at - 1) * INDEX_PAGE, at * INDEX_PAGE).map((id): ui.RowItem => {
      const meta = this.meta(id);
      const r = this.se.result(id);
      const built = buildStatus(r, queued.includes(id), !!kvGet(this.db, `selfedit.timed_out.${id}`));
      const build = built === "building" && interrupted(this.db, id) ? "interrupted" : built;
      const outcome = shipOutcome(this.se.shipped(id), this.approvedAt(id) !== undefined);
      const held = outcome === "not shipped" ? this.heldText(id) : undefined;
      const ship = held ? held.replace(/^ready, /, "") : outcome;
      const of = rebuildOf(meta.title ?? "");
      const replaced = this.replacedBy(id, retries, shippedTitles);
      const details = [
        meta.queued_at ? this.when(meta.queued_at) : "",
        r?.cost_usd !== undefined ? `$${r.cost_usd.toFixed(2)}` : "",
        of ? `rebuilds ${this.ref(of, app)}` : "",
      ].filter(Boolean);
      // The title is the link rather than the whole row: the detail line can hold a link of its own.
      return {
        title: `<a href="${escapeHtml(this.href(id, app))}">#${id} ${escapeHtml(`${apps.has(meta.project ?? "") ? `${apps.get(meta.project!)}: ` : ""}${meta.title ?? ""}`)}</a>`,
        meta: `${tone(build, build === "building" ? "building" : `build ${escapeHtml(build)}`)} · ${tone(ship, /^(failed|refused)$/.test(ship) ? `ship ${escapeHtml(ship)}` : escapeHtml(ship))}${replaced ? ` · replaced by ${this.ref(replaced, app)}` : ""}`,
        detail: details.join(" · "),
      };
    });
    const list = app ? "/changes?" : `${rel(this.indexLink())}&`;
    const base = away ? `${list}show=archived&` : list;
    const filter = ui.links([{ label: "current", href: list.slice(0, -1), current: !away }, { label: `archived (${away ? ids.length : all.length - ids.length})`, href: `${list}show=archived`, current: away }]);
    const pager = pages > 1 ? ui.footer([at > 1 ? `<a href="${escapeHtml(`${base}page=${at - 1}`)}">← newer</a>` : "", `page ${at} of ${pages}`, at < pages ? `<a href="${escapeHtml(`${base}page=${at + 1}`)}">older →</a>` : ""]) : "";
    return this.shell(apps.size ? "Builds" : "Self-edits", `<p>${filter}</p><p class="meta">${ids.length} ${away ? "archived" : "in all"}, newest first.</p><div class="edits">${ui.rows(items, away ? "None archived." : "None yet.")}</div>${pager}`, "", app);
  }

  /**
   * Route for /changes on the tailnet pages server. Every path needs a link Mormo signed, or the
   * owner's app session (useApp); a page opened by the session keeps no key on its links.
   */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> {
    const k = url.searchParams.get("k");
    const html = (s: string) => res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" }).end(s);
    const text = (s: string) => res.writeHead(200, { ...headers, "Content-Type": "text/plain; charset=utf-8" }).end(s);
    // With the app's session, a page shows in the app (nav, plain links) even when opened by a
    // signed link from a card; without it, the signed key alone opens it, as in Signal.
    const session = !!this.app?.session(req);
    if (/^\/changes\/?$/.test(url.pathname)) {
      const page = Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1;
      const away = url.searchParams.get("show") === "archived";
      if (session) return html(this.index(true, page, away)), true;
      if (this.pages.checkSigned("/changes", k)) return html(this.index(false, page, away)), true;
    }
    const [, tapped, action] = (req.method === "POST" && /^\/changes\/(\d+)\/(diagnose|archive|unarchive)$/.exec(url.pathname)) || [];
    // Only the session: a signed link opens the page, but can't start anything from it. Its cookie is
    // SameSite=Lax, and a request a browser says came from another site is refused here too.
    if (tapped && session && this.meta(tapped).title !== undefined) {
      req.resume();
      if (!sameSite(req)) return res.writeHead(403, headers).end("wrong origin\n"), true;
      if (action === "diagnose") this.startDiagnosis(tapped);
      else this.setArchived(tapped, action === "archive");
      return res.writeHead(303, { ...headers, Location: this.appLink(tapped) }).end(), true;
    }
    const m = /^\/changes\/(\d+)(?:\/(diff|log\/([a-z-]+)))?$/.exec(url.pathname);
    if (m && (session || this.pages.checkSigned(`/changes/${m[1]}`, k)) && this.meta(m[1]!).title !== undefined) {
      const id = m[1]!;
      // The buttons are forms, which the pages server's policy blocks everywhere else.
      const csp = headers["Content-Security-Policy"];
      if (!m[2] && session && csp) headers = { ...headers, "Content-Security-Policy": csp.replace("form-action 'none'", "form-action 'self'") };
      if (!m[2]) html(this.page(id, session ? undefined : k!, url.searchParams.get("view") === "split"));
      else if (m[2] === "diff") text(this.se.diff(id));
      else if ((LOGS as readonly string[]).includes(m[3]!)) text(this.se.log(id, m[3] as LogName) || "(empty)\n");
      else res.writeHead(404, headers).end("not found\n");
      return true;
    }
    res.writeHead(404, headers).end("not found\n");
    return true;
  }
}

const num = (n: number | undefined) => (n === undefined ? "<td class=n></td>" : `<td class=n>${n}</td>`);
const code = (l: DiffLine | undefined) => (l ? `<td class="c ${l.kind}">${escapeHtml(l.text)}</td>` : `<td class="c empty"></td>`);

function unifiedRows(lines: DiffLine[]): string {
  return lines
    .map((l) => (l.kind === "hunk" || l.kind === "note" ? `<tr class="${l.kind}"><td colspan=3>${escapeHtml(l.text)}</td></tr>` : `<tr class="${l.kind}">${num(l.old)}${num(l.new)}<td class="c">${escapeHtml(l.text)}</td></tr>`))
    .join("");
}

/** Side by side: removed lines on the left, paired with the added lines that replace them. */
function splitRows(lines: DiffLine[]): string {
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const l = lines[i]!;
    if (l.kind === "hunk" || l.kind === "note") {
      out.push(`<tr class="${l.kind}"><td colspan=4>${escapeHtml(l.text)}</td></tr>`);
      i++;
    } else if (l.kind === "ctx") {
      out.push(`<tr>${num(l.old)}${code(l)}${num(l.new)}${code(l)}</tr>`);
      i++;
    } else {
      const dels: DiffLine[] = [];
      const adds: DiffLine[] = [];
      while (lines[i]?.kind === "del") dels.push(lines[i++]!);
      while (lines[i]?.kind === "add") adds.push(lines[i++]!);
      for (let j = 0; j < Math.max(dels.length, adds.length); j++) out.push(`<tr>${num(dels[j]?.old)}${code(dels[j])}${num(adds[j]?.new)}${code(adds[j])}</tr>`);
    }
  }
  return out.join("");
}

// What only these pages need, on top of src/ui: the diff. With no colors, an added or removed
// line is marked the way a raw diff marks it, by a + or - before the code (CSS, so copying the
// code doesn't copy the marks). The page never scrolls sideways (long words wrap); each file's
// code scrolls in its own box, the one place a long line stays whole.
// Headings are smaller than elsewhere, so the status, the reason and the buttons come on the first screen.
const CSS = `
h1{font-size:22px;margin:8px 0 4px}h2{font-size:18px;margin:24px 0 4px}h3{font-size:16px;margin:16px 0 4px}
.acts{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}.nw{white-space:nowrap}
.flags{margin:12px 0;padding-left:12px;border-left:3px solid var(--ink)}.flags.meta{border-left-color:var(--rule)}.flags p{margin:4px 0}
.times{font-size:14px}.times th,.times td{padding:2px 16px 2px 0;border:0}.times th{color:var(--mute);font-weight:normal;white-space:normal;vertical-align:bottom}
.jumps{display:flex;flex-wrap:wrap;gap:0 20px}.jumps a{line-height:32px;white-space:nowrap}
.edits ul{list-style:none;padding:0}.edits li{margin:0;padding:8px 0;border-bottom:1px solid var(--rule)}
.edits-nav{font-family:var(--lm);font-size:14px}.brief{white-space:pre-wrap}.summary h1,.summary h2,.summary h3{font-size:16px}.summary pre{white-space:pre;overflow-wrap:normal}
.code{overflow-x:auto;border:1px solid var(--rule)}
.code table{min-width:100%;font:13px/1.45 var(--mono)}
.code td{padding:0 8px;white-space:pre;border:0}
.code td.n{color:var(--mute);text-align:right;user-select:none;-webkit-user-select:none;min-width:2.5rem;border-right:1px solid var(--rule)}
.code td.c:before{content:"\\00a0";user-select:none;-webkit-user-select:none}
.code .add>.c:before,.code .c.add:before{content:"+"}.code .del>.c:before,.code .c.del:before{content:"-"}
.code .hunk td,.code .note td{color:var(--mute);border-top:1px solid var(--rule)}
.split td.c{width:50%}`;

/** A status word's color class: green when done, amber while waiting or under way, red when it failed. */
export function toneOf(status: string): string {
  if (/^(failed|refused|rolled back|ship failed|ship refused|timed out|interrupted)|timed out|failed$/.test(status)) return "err";
  if (/^(shipped|ready|no change)$/.test(status) || /^shipped\b/.test(status)) return "st-ok";
  if (/^(queued|building|shipping|ready, )/.test(status)) return "st-warn";
  return "";
}

/** HTML in its status color, or as it is when the status has none. */
const tone = (status: string, html: string) => (toneOf(status) ? `<span class="${toneOf(status)}">${html}</span>` : html);
