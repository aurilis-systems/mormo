import { kvGet, kvSet, type DB } from "./db.js";
import type { BuildResult, SelfEdit, ShipStatus } from "./selfedit.js";
import { rebuildOf, timedOut } from "./changes.js";
import type { ToolCtx, ToolDef } from "./tools/types.js";
import { askHash, type Actions } from "./agent/actions.js";
import { wrapUntrusted } from "./sanitize.js";
import { esc } from "./cards.js";
import { PART } from "./markdown.js";

// When a self-edit fails (a check, a timeout, a builder error) or a ship fails or rolls back,
// Mormo reads the failure, sorts out the likely cause and proposes a fix: a retry brief, or for
// infra failures a plain requeue, as an ordinary code_change_request approval. Nothing here
// builds or ships: the proposal is only an approval waiting on the owner's code, and the cap
// below stops a lineage of retries from looping.
//
// Everything read here came from the builder or the shipper (logs, summary, file names) and is
// untrusted. The owner sees it as text and on a private page; what goes into a retry brief is
// only names cut down to a safe alphabet, so a log line can't write the builder's instructions.
//
// Mormo can't run tests itself (it never touches code), and the builder only runs what's
// queued, so "does this fail on base too?" is answered from other builds on the same base
// commit: a test that failed there without being touched is pre-existing, one that passed there
// points at this diff.

/** Automatic retry proposals per lineage (the original request and its retries). After that, diagnose and stop. */
export const MAX_RETRY_PROPOSALS = 2;

/** code_change_request's limits, so a proposal always fits the approval in full. */
const TITLE_MAX = 72;
const REQUEST_MAX = 2500;

export type Cause = "regression" | "pre_existing" | "infra" | "unclear";

export interface Proposal {
  kind: "retry" | "requeue";
  title: string;
  request: string;
}

export interface Diagnosis {
  id: string;
  /** What failed: the build or its ship. */
  stage: "build" | "ship";
  /** "tests failed (2: …)", "timed out", "ship rolled back", in the owner's words. */
  what: string;
  cause: Cause;
  /** True when the cause is inferred rather than shown by the logs. */
  guess: boolean;
  evidence: string[];
  failingTests: string[];
  errorFiles: string[];
  /** The fix the retry asks for, in a sentence. */
  fix?: string;
  proposal?: Proposal;
  /** Why no proposal: the cap, or nothing safe to propose. */
  stopped?: string;
}

export interface FailureInput {
  id: string;
  title: string;
  request: string;
  result?: BuildResult;
  ship?: ShipStatus;
  timedOut: boolean;
  files: string[];
  logs: { test: string; typecheck: string; eval: string; shipVerify: string; claude: string };
  /** Other builds on the same base commit: what they failed, and which checks they passed. */
  siblings: { id: string; files: string[]; failingTests: string[]; tests?: string; typecheck?: string; failingEvals: string[] }[];
  /** Automatic proposals already made in this lineage. */
  proposals: number;
}

// Names from logs, cut to a plain alphabet and length before they go anywhere near a brief.
const safeName = (s: string) =>
  s
    .replace(/[^\w .,:()'/#-]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
const uniq = <T>(xs: T[]) => [...new Set(xs)];
const PATH = /^[\w./-]{1,120}$/;
const SHA = /^[0-9a-f]{40}$/;

/** Failing test names in node's test runner output, TAP or spec reporter. File-level entries are kept as files. */
export function failingTests(log: string): string[] {
  const out: string[] = [];
  for (const m of log.matchAll(/^\s*not ok \d+ - (.+)$/gm)) out.push(m[1]!);
  for (const m of log.matchAll(/^\s*✖ (.+?)(?: \([\d.]+m?s\))?$/gm)) if (!/^failing tests:?$/.test(m[1]!.trim())) out.push(m[1]!);
  return uniq(out.map(safeName).filter((s) => s && !/\.test\.ts$/.test(s))).slice(0, 10);
}

/** Test files the test log mentions next to a failure (locations in TAP's yaml or spec's "test at"). */
export function failingTestFiles(log: string): string[] {
  const out: string[] = [];
  for (const m of log.matchAll(/^\s*not ok \d+ - \S*?\b(test\/[\w.-]+\.test\.ts)\s*$/gm)) out.push(m[1]!);
  for (const m of log.matchAll(/(?:location: '|test at )[^'\n]*?\b(test\/[\w.-]+\.test\.ts)/g)) out.push(m[1]!);
  for (const m of log.matchAll(/^\s*✖ (test\/[\w.-]+\.test\.ts)/gm)) out.push(m[1]!);
  return uniq(out).slice(0, 10);
}

/** Files with typecheck errors, and the error codes: "src/x.ts(3,4): error TS2322: …". */
export function typecheckErrors(log: string): { files: string[]; codes: string[] } {
  const ms = [...log.matchAll(/^([\w./-]+\.tsx?)\(\d+,\d+\): error (TS\d+)/gm)];
  return { files: uniq(ms.map((m) => m[1]!)).slice(0, 10), codes: uniq(ms.map((m) => m[2]!)).slice(0, 5) };
}

/** Behaviour-suite scenarios that failed: "✗ name (12s, $0.10)" or "✗ name: error …". */
export function failingEvals(log: string): string[] {
  return uniq([...log.matchAll(/^✗ (.+?)(?: #\d+)?(?: \(\d+s, \$[\d.]+\)|: error\b.*)$/gm)].map((m) => safeName(m[1]!))).slice(0, 10);
}

/** The builder couldn't reach the model: no API access, auth, credit, network. */
const API_TROUBLE = /api[_ ]error|authentication_error|invalid (?:x-)?api[ -]key|credit balance|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|overloaded_error|rate_limit_error|could not resolve host|network is unreachable/i;
/** Ship failures that say nothing about the code: the shipper's own preconditions. */
const SHIP_INFRA = /diff doesn't match|main changed|bad commit ids|isn't a single commit|timed out|timeout/i;

/** The test file for a source file, by this repo's naming: src/tools/news.ts → test/news.test.ts. */
const testFor = (f: string) => `test/${f.replace(/^.*\//, "").replace(/\.tsx?$/, "")}.test.ts`;

/** The title a retry goes under; rebuildOf reads the lineage back from it. */
export function retryTitle(id: string, title: string): string {
  const t = `Retry #${id}: ${title.replace(/^(?:retry|rebuild|requeue|redo|rebase)\b[^:]{0,40}:\s*/i, "")}`;
  return t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1)}…` : t;
}

/** Work out what failed, why, and what to propose. Pure: everything it reads is in the input. */
export function diagnose(f: FailureInput): Diagnosis {
  const r = f.result;
  const s = f.ship && (f.ship.status === "failed" || f.ship.status === "rolled_back") ? f.ship : undefined;
  const d: Diagnosis = { id: f.id, stage: s ? "ship" : "build", what: "", cause: "unclear", guess: true, evidence: [], failingTests: [], errorFiles: [] };
  const changed = new Set(f.files);
  const touchedTest = (t: string) => changed.has(t) || f.files.some((x) => x.startsWith("src/") && testFor(x) === t);

  // The checks' logs: the builder's for a build, the shipper's re-run for a ship.
  const testLog = s ? f.logs.shipVerify : f.logs.test;
  const tc = typecheckErrors(s ? f.logs.shipVerify : f.logs.typecheck);
  const tests = failingTests(testLog);
  const testFiles = failingTestFiles(testLog);
  const evals = s ? [] : failingEvals(f.logs.eval);
  d.failingTests = [...tests, ...evals];
  d.errorFiles = tc.files;

  const infra = (what: string, why: string) => {
    Object.assign(d, { what, cause: "infra" as const, guess: false });
    d.evidence.push(why);
  };

  if (s) {
    // Cut like a test name: d.what goes into the retry brief.
    const detail = safeName((s.detail ?? "").split("\n")[0]!);
    d.what = `ship ${s.status.replace("_", " ")}${detail ? `: ${detail}` : ""}`;
    if (s.status === "failed" && SHIP_INFRA.test(s.detail ?? "")) infra(d.what, `the shipper stopped before deploying (${detail});that's about the repo's state, not the code`);
  } else if (f.timedOut) {
    infra("timed out", "still building after the timeout, with no result from the builder");
  } else if (r?.stage === "npm ci") {
    infra("failed installing packages (npm ci)", "npm ci runs on base before any change is made");
  } else if (r?.stage?.startsWith("revert")) {
    Object.assign(d, { what: `failed at ${safeName(r.stage)}`, cause: "unclear" as const, guess: false });
    d.evidence.push("a revert that doesn't apply needs a person to decide what to keep");
    d.stopped = "a failed revert can't be retried as is; ask for a fresh change instead";
    return d;
  } else if (API_TROUBLE.test(f.logs.claude) && !f.files.length) {
    infra("builder error", "the builder's log shows it couldn't reach the model (no API access) and it changed nothing");
  }

  if (d.cause !== "infra") {
    const checks = [tc.files.length || r?.typecheck === "fail" ? "typecheck" : "", tests.length || testFiles.length || r?.tests === "fail" ? "tests" : "", evals.length || r?.evals === "fail" ? "behaviour suite" : ""].filter(Boolean);
    if (!d.what) d.what = checks.length ? `${checks.join(", ")} failed` : r?.stage ? `failed at ${safeName(r.stage)}` : "failed, with no failing check reported";
    if (d.failingTests.length) d.what += ` (${d.failingTests.slice(0, 3).join("; ")}${d.failingTests.length > 3 ? "; …" : ""})`;

    const onBase = f.siblings.filter((x) => tests.some((t) => x.failingTests.includes(t)) || evals.some((e) => x.failingEvals.includes(e)));
    const passedOnBase = f.siblings.filter((x) => (tests.length || testFiles.length ? x.tests === "pass" : true) && (tc.files.length ? x.typecheck === "pass" : true) && !x.failingEvals.some((e) => evals.includes(e)));

    if (tc.files.some((x) => changed.has(x))) {
      Object.assign(d, { cause: "regression" as const, guess: false });
      d.evidence.push(`typecheck errors (${tc.codes.join(", ")}) in files this diff changed: ${tc.files.filter((x) => changed.has(x)).join(", ")}`);
    } else if (testFiles.some(touchedTest)) {
      Object.assign(d, { cause: "regression" as const, guess: false });
      d.evidence.push(`failing tests are in ${testFiles.filter(touchedTest).join(", ")}, which this diff changed or tests code it changed`);
    } else if (onBase.length) {
      Object.assign(d, { cause: "pre_existing" as const, guess: false });
      d.evidence.push(`the same failure shows in #${onBase.map((x) => x.id).join(", #")}, built on the same base without touching it`);
    } else if (tc.files.length) {
      Object.assign(d, { cause: "regression" as const, guess: true });
      d.evidence.push(`typecheck errors (${tc.codes.join(", ")}) in ${tc.files.join(", ")}: not files this diff changed, but base typechecks${passedOnBase.length ? ` (#${passedOnBase[0]!.id} on the same base passed)` : ""}, so likely a type this diff changed`);
    } else if (s?.status === "rolled_back") {
      Object.assign(d, { cause: "regression" as const, guess: true });
      d.evidence.push("it deployed and Mormo wasn't healthy on it, so the previous version came back; the shipper's checks passed");
    } else if ((tests.length || testFiles.length || evals.length) && passedOnBase.length) {
      Object.assign(d, { cause: "regression" as const, guess: true });
      d.evidence.push(`#${passedOnBase[0]!.id}, on the same base, passed these checks, so they likely fail only with this diff (or are flaky)`);
    } else if (evals.length && !tests.length) {
      Object.assign(d, { cause: "regression" as const, guess: true });
      d.evidence.push("the behaviour suite runs only when the agent or its tools changed, and model-graded scenarios can be flaky; no build on the same base to compare");
    } else {
      d.evidence.push(d.failingTests.length || testFiles.length ? "the failing tests aren't in files this diff changed, and no other build on the same base to compare" : "no failing check or error in the logs points at a cause");
    }
  }

  // The fix the retry asks for: only names and codes, never log text.
  if (d.cause === "regression" || d.cause === "unclear" || d.cause === "pre_existing") {
    const parts: string[] = [];
    if (tc.files.length) parts.push(`fix the typecheck errors (${tc.codes.join(", ")}) in ${tc.files.join(", ")}`);
    if (tests.length || testFiles.length) parts.push(`make the failing tests pass${tests.length ? ` (${tests.slice(0, 5).join("; ")})` : ""}${testFiles.length ? ` in ${testFiles.join(", ")}` : ""}`);
    if (evals.length) parts.push(`make the behaviour-suite scenarios pass (${evals.slice(0, 5).join("; ")})`);
    if (s?.status === "rolled_back") parts.push("find why Mormo wasn't healthy after deploying it (startup, config or a crash on load) and fix that");
    if (d.cause === "pre_existing") parts.push("this failure also shows on base: re-run it first; if it passes, change nothing for it; if it fails without your change too, fix it minimally and say so");
    d.fix = parts.length ? `${parts.join("; ")}.` : "find out from the checks' output why it failed, and fix that.";
  }

  if (f.proposals >= MAX_RETRY_PROPOSALS) {
    d.stopped = `${MAX_RETRY_PROPOSALS} automatic retries were already proposed for this request, so no more; say if you want another`;
    return d;
  }
  if (!f.request) {
    d.stopped = "the original brief isn't on record, so there's nothing to requeue";
    return d;
  }
  const title = retryTitle(f.id, f.title);
  if (d.cause === "infra") {
    // The same brief the owner approved before; only the title links it back.
    d.proposal = { kind: "requeue", title, request: f.request.slice(0, REQUEST_MAX) };
    return d;
  }
  const from =
    r?.base && r.commit && SHA.test(r.base) && SHA.test(r.commit)
      ? `Start from that attempt rather than from scratch: its change is \`git diff ${r.base} ${r.commit}\` in this repo. Reapply it (on current main), then fix the failure.`
      : "Its diff isn't available, so make the change again, avoiding the failure.";
  const head = [
    `Retry of self-edit #${f.id} ("${safeName(f.title)}"), which failed: ${d.what}.`,
    from,
    `Likely cause (${d.guess ? "a guess" : "from the logs"}): ${CAUSE[d.cause]}.`,
    `Fix: ${d.fix}`,
    "If the failure turns out not to come from this change, say so in the summary rather than working around it.",
    "",
    "The original request:",
    "",
  ].join("\n");
  const room = REQUEST_MAX - head.length;
  const original = f.request.length > room ? `${f.request.slice(0, room - 1)}…` : f.request;
  d.proposal = { kind: "retry", title, request: head + original };
  return d;
}

const CAUSE: Record<Cause, string> = {
  regression: "a regression from this diff",
  pre_existing: "a pre-existing or flaky failure that also fails on base",
  infra: "infrastructure, not the code",
  unclear: "unclear",
};

/** The 2–3 lines texted to the owner, before the approval. */
export function diagnosisText(d: Diagnosis, link: string): string {
  // Under the failure's card, so short: the cause in a line, the evidence on the diagnosis page.
  const name = `#${d.id}${d.stage === "ship" ? " (ship)" : ""}`;
  return [
    `🩺 ${esc(`${name}: ${d.what}. Likely cause: ${CAUSE[d.cause]}${d.guess ? " (a guess)" : ""}.`)}`,
    ...(d.stopped ? [esc(`No retry proposed: ${d.stopped}.`)] : []),
    `[Diagnosis for #${d.id}](${link})`,
  ].join("\n");
}

const fence = (s: string) => ["```", s.replaceAll("```", "ʼʼʼ"), "```"].join("\n");

/** The private review page: everything from the builder or shipper is fenced, not rendered. */
export function diagnosisPage(d: Diagnosis, f: FailureInput): string {
  const tail = (s: string) => (s.length > 4000 ? `…${s.slice(-4000)}` : s);
  const logs: [string, string][] = d.stage === "ship" ? [["Ship-verify log", f.logs.shipVerify]] : [["Typecheck log", f.logs.typecheck], ["Test log", f.logs.test], ["Behaviour-suite log", f.logs.eval]];
  return [
    `**Self-edit #${d.id}** ${safeName(f.title)}: ${d.stage} failed`,
    "",
    `- What failed: ${d.what}`,
    `- Likely cause: ${CAUSE[d.cause]}${d.guess ? " (a guess: nothing in the logs shows it outright)" : " (from the logs)"}`,
    ...d.evidence.map((e) => `- Evidence: ${e}`),
    d.fix ? `- Fix asked for: ${d.fix}` : "",
    "",
    `Files changed: ${f.files.filter((x) => PATH.test(x)).join(", ") || "none"}`,
    "",
    d.proposal ? `**Proposed ${d.proposal.kind}** (waiting on your approval; nothing runs until you approve it): ${d.proposal.title}` : `**No retry proposed**: ${d.stopped ?? "nothing to propose"}.`,
    d.proposal ? fence(d.proposal.request) : "",
    "",
    "Builder's summary (written by the builder, unverified):",
    fence((f.result?.summary ?? "").slice(0, 4000)),
    ...logs.filter(([, s]) => s.trim()).flatMap(([n, s]) => ["", `${n} (tail):`, fence(tail(s))]),
    d.stage === "ship" ? `\nShipper's detail:\n${fence(f.ship?.detail ?? "")}` : "",
  ]
    .filter((x) => x !== "")
    .join("\n");
}

type SE = Pick<SelfEdit, "result" | "shipped" | "log">;

function meta(db: DB, id: string): { title?: string; request?: string } {
  try {
    return JSON.parse(kvGet(db, `selfedit.job.${id}`) ?? "{}");
  } catch {
    return {};
  }
}

const jobIds = (db: DB) =>
  (db.prepare("SELECT key FROM kv WHERE key LIKE 'selfedit.job.%'").all() as { key: string }[])
    .map((r) => r.key.slice(13))
    .filter((id) => /^\d+$/.test(id))
    .sort((a, b) => Number(b) - Number(a));

/** The first request in a retry chain, following "Retry #N" titles back (bounded: titles are only text). */
export function lineageRoot(db: DB, id: string): string {
  let cur = id;
  for (let i = 0; i < 20; i++) {
    const parent = rebuildOf(meta(db, cur).title ?? "");
    if (!parent || parent === cur || Number(parent) >= Number(cur)) break;
    cur = parent;
  }
  return cur;
}

/** Whether a build failed (a check, a timeout, or its ship), so a retry replaces it. */
function failed(se: Pick<SelfEdit, "result" | "shipped">, db: DB, id: string): boolean {
  const r = se.result(id);
  const s = se.shipped(id)?.status;
  return r?.status === "failed" || (r?.status === "building" && timedOut(db, id)) || s === "failed" || s === "rolled_back";
}

/**
 * The retry that replaced this failed build, if one was approved and queued: a job titled
 * "Retry #<id>…" (only the owner's approval queues one). A superseded build is never offered or
 * shipped, so the failed one can't go out by mistake once its fix is on the way.
 */
export function supersededBy(se: Pick<SelfEdit, "result" | "shipped">, db: DB, id: string): string | undefined {
  if (!failed(se, db, id)) return undefined;
  return jobIds(db)
    .filter((j) => Number(j) > Number(id))
    .reverse()
    .find((j) => rebuildOf(meta(db, j).title ?? "") === id);
}

/**
 * code_ship refuses a superseded build, both when asking and when running an approval made
 * before the retry was queued. Wrapped here because the self-edit tools themselves are off
 * limits to self-edits; every other tool passes through unchanged.
 */
export function guardSuperseded(def: ToolDef): ToolDef {
  if (def.name !== "code_ship") return def;
  const check = (i: unknown, ctx: ToolCtx) => {
    const id = (i as { id?: string }).id ?? "";
    const by = ctx.selfEdit && supersededBy(ctx.selfEdit, ctx.db, id);
    if (by) throw new Error(`build #${id} failed and was superseded by retry #${by}; it can't ship`);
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

export class Diagnoser {
  constructor(
    private se: SE,
    private db: DB,
  ) {}

  /** Everything diagnose() needs, read from the job files. */
  input(id: string, ship?: ShipStatus): FailureInput {
    const m = meta(this.db, id);
    const result = this.se.result(id);
    const siblings = [];
    if (result?.base) {
      for (const j of jobIds(this.db).slice(0, 30)) {
        if (j === id) continue;
        const o = this.se.result(j);
        if (!o || o.base !== result.base || o.status === "building") continue;
        siblings.push({ id: j, files: o.files ?? [], failingTests: failingTests(this.se.log(j, "test")), tests: o.tests, typecheck: o.typecheck, failingEvals: failingEvals(this.se.log(j, "eval")) });
      }
    }
    return {
      id,
      title: m.title ?? "",
      request: m.request ?? "",
      result,
      ship,
      timedOut: timedOut(this.db, id),
      files: result?.files ?? [],
      logs: { test: this.se.log(id, "test"), typecheck: this.se.log(id, "typecheck"), eval: this.se.log(id, "eval"), shipVerify: this.se.log(id, "ship-verify"), claude: this.se.log(id, "claude") },
      siblings,
      proposals: Number(kvGet(this.db, `selfedit.retry_proposals.${lineageRoot(this.db, id)}`) ?? "0"),
    };
  }

  /**
   * Diagnose a failed build or ship, once per outcome (a timed-out build that later finishes
   * failed, or a ship retried after a failure, doesn't get a second proposal for the same
   * thing). Returns undefined when it was already diagnosed, or isn't a failure.
   */
  diagnose(id: string, ship?: ShipStatus): { diagnosis: Diagnosis; input: FailureInput } | undefined {
    if (ship && ship.status !== "failed" && ship.status !== "rolled_back") return undefined;
    const key = ship ? `selfedit.diagnosed.ship.${id}.${ship.at}` : `selfedit.diagnosed.build.${id}`;
    if (kvGet(this.db, key)) return undefined;
    if (!ship && !failed(this.se, this.db, id)) return undefined;
    kvSet(this.db, key, String(Date.now()));
    const input = this.input(id, ship);
    return { diagnosis: diagnose(input), input };
  }

  /**
   * Called on each poll: failed builds whose retry has since been approved and queued, marked
   * superseded (for the review pages) and returned once each. The ship guard above doesn't
   * wait for this: it asks supersededBy() live.
   */
  supersedeNew(): { id: string; by: string }[] {
    const out: { id: string; by: string }[] = [];
    for (const id of jobIds(this.db).slice(0, 30)) {
      if (kvGet(this.db, `selfedit.superseded.${id}`)) continue;
      const by = supersededBy(this.se, this.db, id);
      if (!by) continue;
      kvSet(this.db, `selfedit.superseded.${id}`, by);
      out.push({ id, by });
    }
    return out;
  }

  /**
   * Diagnose, publish the detail page, and within the cap queue the proposal as an ordinary
   * code_change_request approval (the same confirm text the model's ask would show, in full).
   * Only proposes: nothing is queued for the builder until the owner answers with the code.
   * Returns the lines for the owner and an event for the model, or undefined if already done.
   */
  handle(
    id: string,
    ship: ShipStatus | undefined,
    deps: {
      publish: (title: string, markdown: string) => string;
      actions: Pick<Actions, "create" | "duplicate">;
      /** code_change_request, so the approval runs the same tool, checks and all. */
      def: ToolDef | undefined;
      ctx: ToolCtx;
      expiry: (code: string) => string;
      now: number;
    },
  ): { text: string; event: string; code?: string; diagnosis: Diagnosis } | undefined {
    const out = this.diagnose(id, ship);
    if (!out) return undefined;
    const { diagnosis: d, input } = out;
    const link = deps.publish(`Self-edit #${id}: diagnosis`, diagnosisPage(d, input));
    let text = diagnosisText(d, link);
    let code: string | undefined;
    const p = d.proposal;
    const req = p && { title: p.title, request: p.request };
    if (p && req && deps.def?.name === "code_change_request" && deps.def.confirm && deps.def.input.safeParse(req).success) {
      if (deps.actions.duplicate(askHash(deps.def.name, req), deps.now)) text += `\nThat ${p.kind} is already waiting for your OK.`;
      else {
        const summary = deps.def.confirm(req, deps.ctx);
        code = deps.actions.create(deps.def.name, req, summary, deps.now);
        this.proposed(id);
        const what = p.kind === "requeue" ? "Proposed requeue (same brief as before)" : "Proposed retry";
        // Its own part (PART), so the app shows the batch's card and Signal gets it as written.
        text += `${PART}🔐 Needs your OK (code ${code})\nApproval · waiting on you\n${what}:\n${summary}\n\nReply "yes ${code}" to start it or "no ${code}" to leave it. ${deps.expiry(code)}.`;
      }
    }
    const event =
      `Self-edit #${id} ${d.stage} failed; Mormo diagnosed it (${CAUSE[d.cause]}${d.guess ? ", a guess" : ""}) and told the owner` +
      (code ? `, with a proposed ${p!.kind} waiting on their approval (nothing started).` : d.stopped ? `; no retry proposed: ${d.stopped}.` : ".") +
      `\n${wrapUntrusted("self-edit diagnosis", [d.what, ...d.evidence].join("\n").slice(0, 800))}`;
    return { text, event, code, diagnosis: d };
  }

  /** A proposal went out as an approval: it counts against the lineage's cap whether or not it's approved. */
  proposed(id: string): void {
    const root = lineageRoot(this.db, id);
    const k = `selfedit.retry_proposals.${root}`;
    kvSet(this.db, k, String(Number(kvGet(this.db, k) ?? "0") + 1));
  }
}
