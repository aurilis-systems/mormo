import { z } from "zod";
import { kvGet, kvSet, type DB } from "./db.js";
import { buildLabel, type BuildResult, type SelfEdit, type ShipStatus } from "./selfedit.js";
import { outcomeKey, rebuildOf, saveDiagnosis, setRetryOf, storedRetryOf, timedOut } from "./changes.js";
import { archived, interrupted } from "./shipqueue.js";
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
// "Does this fail on main too?" is answered by the builder, which runs failing checks again there
// without the change. If they fail all the same, a retry would only fail again, so the proposal
// is a fix for main instead. Where it couldn't say (behaviour suite, a killed build), other builds
// on the same base commit are the next best evidence.

/** Automatic retry proposals per lineage (the original request and its retries). After that, diagnose and stop. */
export const MAX_RETRY_PROPOSALS = 2;

/** code_change_request's limits, so a proposal always fits the approval in full. */
const TITLE_MAX = 72;
const REQUEST_MAX = 2500;

export type Cause = "regression" | "main_broken" | "pre_existing" | "too_big" | "infra" | "unclear";

export interface Proposal {
  kind: "retry" | "requeue" | "fix_main";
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
  /** The app it's a build of, by the name the owner knows; absent for Mormo itself. */
  app?: string;
  title: string;
  request: string;
  result?: BuildResult;
  ship?: ShipStatus;
  timedOut: boolean;
  files: string[];
  logs: { test: string; testMain: string; typecheck: string; eval: string; shipVerify: string; claude: string };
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
export function failingTests(log: string, max = 10): string[] {
  const out: string[] = [];
  for (const m of log.matchAll(/^\s*not ok \d+ - (.+)$/gm)) out.push(m[1]!);
  for (const m of log.matchAll(/^\s*✖ (.+?)(?: \([\d.]+m?s\))?$/gm)) if (!/^failing tests:?$/.test(m[1]!.trim())) out.push(m[1]!);
  return uniq(out.map(safeName).filter((s) => s && !/\.test\.ts$/.test(s))).slice(0, max);
}

/** Test files the test log mentions next to a failure (locations in TAP's yaml or spec's "test at"). */
export function failingTestFiles(log: string, max = 10): string[] {
  const out: string[] = [];
  for (const m of log.matchAll(/^\s*not ok \d+ - \S*?\b(test\/[\w.-]+\.test\.ts)\s*$/gm)) out.push(m[1]!);
  for (const m of log.matchAll(/(?:location: '|test at )[^'\n]*?\b(test\/[\w.-]+\.test\.ts)/g)) out.push(m[1]!);
  for (const m of log.matchAll(/^\s*✖ (test\/[\w.-]+\.test\.ts)/gm)) out.push(m[1]!);
  return uniq(out).slice(0, max);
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
const SHIP_INFRA = /diff doesn't match|changed since this was built|bad commit ids|isn't a single commit|timed out|timeout/i;

/** The model run failed, in the builder's own fixed words (model_failure in builder.sh). */
const MODEL_RUN = /^the model run: (.+)$/;
const TOO_BIG = /budget|out of time/;
const NEEDS_OWNER = /spend limit|API key/;

const FIX_MAIN = "Fix the checks failing on main";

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

  const logged = tests.length + testFiles.length + tc.files.length + evals.length > 0;
  const modelRun = safeName(MODEL_RUN.exec(r?.stage ?? "")?.[1] ?? "");
  const at = r?.stage ? ` on ${safeName(r.stage)}` : "";

  const infra = (what: string, why: string) => {
    Object.assign(d, { what, cause: "infra" as const, guess: false });
    d.evidence.push(why);
  };

  if (s) {
    // Cut like a test name: d.what goes into the retry brief.
    const detail = safeName((s.detail ?? "").split("\n")[0]!);
    d.what = `ship ${s.status.replace("_", " ")}${detail ? `: ${detail}` : ""}`;
    if (s.again) {
      infra(d.what, "the shipper stopped for a reason of its own, not because of the change");
      if (s.status === "failed") {
        d.stopped = "the build is still good, so I'll ask you to ship the same one again";
        return d;
      }
    } else if (s.status === "failed" && SHIP_INFRA.test(s.detail ?? "")) infra(d.what, `the shipper stopped before deploying (${detail}); that's about the repo's state, not the code`);
  } else if (f.timedOut && !logged) {
    infra(`timed out${at}`, "still building after the timeout, and nothing in its logs so far failed");
  } else if (/^interrupted/.test(r?.stage ?? "") && !logged) {
    infra(safeName(r!.stage!), "the builder was stopped before it finished, and nothing in its logs so far failed");
  } else if (r?.stage === "npm ci") {
    infra("failed installing packages (npm ci)", "npm ci runs on base before any change is made");
  } else if (r?.stage?.startsWith("revert")) {
    Object.assign(d, { what: `failed at ${safeName(r.stage)}`, cause: "unclear" as const, guess: false });
    d.evidence.push("a revert that doesn't apply needs a person to decide what to keep");
    d.stopped = "a failed revert can't be retried as is; ask for a fresh change instead";
    return d;
  } else if (modelRun && TOO_BIG.test(modelRun)) {
    Object.assign(d, { what: `the model run ${modelRun}`, cause: "too_big" as const, guess: false });
    d.evidence.push(`the model was cut off before it finished${f.files.length ? `, with ${f.files.length} file${f.files.length === 1 ? "" : "s"} changed so far` : ""}, so nothing was checked`);
  } else if (modelRun) {
    infra(`the model run failed: ${modelRun}`, NEEDS_OWNER.test(modelRun) ? "the builder couldn't use the model; it will fail again until that's sorted out in the Anthropic console" : "the builder couldn't use the model");
  } else if (API_TROUBLE.test(f.logs.claude) && !f.files.length) {
    infra("builder error", "the builder's log shows it couldn't reach the model (no API access) and it changed nothing");
  }

  // What fails here and on main alike. A fix for main is meant to start from failing tests, so
  // for that one it's no finding.
  const ALL = 1000;
  const names = (log: string) => [...failingTests(log, ALL), ...failingTestFiles(log, ALL)];
  const mainNames = new Set(names(f.logs.testMain));
  const mine = names(testLog);
  const shared = mine.filter((t) => mainNames.has(t));
  const testsOnMain = r?.tests !== "fail" || (r.hung === "tests" ? r.main_tests === "hung" : r.main_tests === "fail" && mine.length > 0 && shared.length === mine.length);
  const typesOnMain = r?.typecheck !== "fail" || r.main_typecheck === "fail";
  const mainBroken = !s && !f.title.includes(FIX_MAIN) && (r?.tests === "fail" || r?.typecheck === "fail") && testsOnMain && typesOnMain;

  if (d.cause !== "infra" && d.cause !== "too_big") {
    const checks = [tc.files.length || r?.typecheck === "fail" ? "typecheck" : "", tests.length || testFiles.length || r?.tests === "fail" ? "tests" : "", evals.length || r?.evals === "fail" ? "behaviour suite" : "", r?.build === "fail" ? "build" : ""].filter(Boolean);
    if (!d.what) d.what = checks.length ? `${checks.join(", ")} failed` : r?.stage ? `failed at ${safeName(r.stage)}` : "failed, with no failing check reported";
    if (r?.hung) d.what += " and never finished";
    if (f.timedOut || /^interrupted/.test(r?.stage ?? "")) d.evidence.push(`it was stopped${at.replace(" on interrupted during", " during")}, but its logs already showed the failure`);
    if (d.failingTests.length) d.what += ` (${d.failingTests.slice(0, 3).join("; ")}${d.failingTests.length > 3 ? "; …" : ""})`;

    const onBase = f.siblings.filter((x) => tests.some((t) => x.failingTests.includes(t)) || evals.some((e) => x.failingEvals.includes(e)));
    const passedOnBase = f.siblings.filter((x) => (tests.length || testFiles.length ? x.tests === "pass" : true) && (tc.files.length ? x.typecheck === "pass" : true) && !x.failingEvals.some((e) => evals.includes(e)));

    if (mainBroken) {
      Object.assign(d, { cause: "main_broken" as const, guess: false });
      d.evidence.push("the builder ran the failed checks again on main without this change, and they fail there the same way");
    } else if (s && r?.tests === "pass" && mine.length) {
      d.evidence.push("the same commit passed these tests in the builder, so they likely depend on the time, the machine or luck rather than on the change");
    } else if (tc.files.some((x) => changed.has(x))) {
      Object.assign(d, { cause: "regression" as const, guess: false });
      d.evidence.push(`typecheck errors (${tc.codes.join(", ")}) in files this diff changed: ${tc.files.filter((x) => changed.has(x)).join(", ")}`);
    } else if (testFiles.some(touchedTest)) {
      Object.assign(d, { cause: "regression" as const, guess: false });
      d.evidence.push(`failing tests are in ${testFiles.filter(touchedTest).join(", ")}, which this diff changed or tests code it changed`);
    } else if (r?.main_tests === "pass" || r?.main_typecheck === "pass") {
      Object.assign(d, { cause: "regression" as const, guess: false });
      d.evidence.push("the failed checks pass on main without this change");
    } else if (onBase.length) {
      Object.assign(d, { cause: "pre_existing" as const, guess: false });
      d.evidence.push(`the same failure shows in #${onBase.map((x) => x.id).join(", #")}, built on the same base without touching it`);
    } else if (tc.files.length) {
      Object.assign(d, { cause: "regression" as const, guess: true });
      d.evidence.push(`typecheck errors (${tc.codes.join(", ")}) in ${tc.files.join(", ")}: not files this diff changed, but base typechecks${passedOnBase.length ? ` (#${passedOnBase[0]!.id} on the same base passed)` : ""}, so likely a type this diff changed`);
    } else if (s?.status === "rolled_back") {
      Object.assign(d, { cause: "regression" as const, guess: true });
      d.evidence.push(`it deployed and ${f.app ?? "Mormo"} wasn't healthy on it, so the previous version came back; the shipper's checks passed`);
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
  if (d.cause === "too_big") {
    d.fix = "finish the change: that attempt is only part of it. Read what it has, do what's missing, and keep to what was asked, so it fits in one run.";
  } else if (d.cause !== "infra") {
    const parts: string[] = [];
    if (r?.hung === "tests") parts.push("find what keeps the test run from ending (a server, timer or socket left open, or a wait for something that never comes) and fix that");
    if (s && r?.tests === "pass" && mine.length) parts.push("make these tests pass whatever the time, time zone or machine");
    if (shared.length && !mainBroken) parts.push(`some of them fail on main too, without the change, so fix those as well: ${shared.slice(0, 5).join("; ")}`);
    if (tc.files.length) parts.push(`fix the typecheck errors (${tc.codes.join(", ")}) in ${tc.files.join(", ")}`);
    if (tests.length || testFiles.length) parts.push(`make the failing tests pass${tests.length ? ` (${tests.slice(0, 5).join("; ")})` : ""}${testFiles.length ? ` in ${testFiles.join(", ")}` : ""}`);
    if (evals.length) parts.push(`make the behaviour-suite scenarios pass (${evals.slice(0, 5).join("; ")})`);
    if (s?.status === "rolled_back") parts.push(`find why ${f.app ?? "Mormo"} wasn't healthy after deploying it (startup, config or a crash on load) and fix that`);
    if (r?.build === "fail") parts.push("make the build command pass");
    if (d.cause === "pre_existing") parts.push("this failure also shows on base: re-run it first; if it passes, change nothing for it; if it fails without your change too, fix it minimally and say so");
    d.fix = parts.length ? `${parts.join("; ")}.` : "find out from the checks' output why it failed, and fix that.";
  }

  if (mainBroken) {
    // The same words whichever build found it, so two builds failing on one broken main ask once.
    d.proposal = {
      kind: "fix_main",
      title: FIX_MAIN,
      request: [
        `${f.app ?? "Mormo"}'s main branch fails its own checks with no change made to it, so every ${f.app === undefined ? "self-edit" : "build"} fails until it's fixed: ${d.what}${testFiles.length ? `, in ${testFiles.join(", ")}` : ""}.`,
        "",
        `Fix: ${d.fix}`,
        "Find out why first. A test that depends on today's date, the time of day, the time zone or the machine is a common cause: then fix the test so it always holds. If the code is wrong, fix the code. Make the smallest change that does it, don't skip, delete or weaken a test, and change nothing else. Done means the typecheck and the whole test suite pass.",
      ].join("\n").slice(0, REQUEST_MAX),
    };
    return d;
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
    `Retry of ${f.app === undefined ? "self-edit" : "build"} #${f.id} ("${safeName(f.title)}"), which failed: ${d.what}.`,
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
  main_broken: "main itself is broken, not this change",
  too_big: "the change was too much for one run",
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
    ...(d.proposal?.kind === "fix_main" ? [esc(`Trying #${d.id} again would fail the same way. Once main is fixed, ask me to retry it.`)] : []),
    ...(d.stopped ? [esc(`No retry proposed: ${d.stopped}.`)] : []),
    `[Diagnosis for #${d.id}](${link})`,
  ].join("\n");
}

const fence = (s: string) => ["```", s.replaceAll("```", "ʼʼʼ"), "```"].join("\n");

/** The private review page: everything from the builder or shipper is fenced, not rendered. */
export function diagnosisPage(d: Diagnosis, f: FailureInput): string {
  const tail = (s: string) => (s.length > 4000 ? `…${s.slice(-4000)}` : s);
  const logs: [string, string][] = d.stage === "ship" ? [["Ship-verify log", f.logs.shipVerify]] : [["Typecheck log", f.logs.typecheck], ["Test log", f.logs.test], ["Test log on main, without the change", f.logs.testMain], ["Behaviour-suite log", f.logs.eval]];
  return [
    `**${buildLabel(d.id, f.app)}** ${safeName(f.title)}: ${d.stage} failed`,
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

/** Enough of a test log for every failure's name, not only the last few. */
const LOG_MAX = 300_000;

type SE = Pick<SelfEdit, "result" | "shipped" | "log" | "projectOf" | "appOf" | "label">;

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

/** The edit this one retries: the stored link, or its title for one queued before links were stored. */
const retryOf = (db: DB, id: string) => storedRetryOf(db, id) ?? rebuildOf(meta(db, id).title ?? "");

/** The first request in a retry chain, following retries back (bounded: titles are only text). */
export function lineageRoot(db: DB, id: string): string {
  let cur = id;
  for (let i = 0; i < 20; i++) {
    const parent = retryOf(db, cur);
    if (!parent || parent === cur || Number(parent) >= Number(cur)) break;
    cur = parent;
  }
  return cur;
}

/** Whether a build failed (a check, a timeout, a restart, or its ship), so a retry replaces it. */
function failed(se: Pick<SelfEdit, "result" | "shipped">, db: DB, id: string): boolean {
  const r = se.result(id);
  const s = se.shipped(id)?.status;
  return r?.status === "failed" || (r?.status === "building" && (timedOut(db, id) || interrupted(db, id))) || s === "failed" || s === "rolled_back";
}

/**
 * The retry that replaced this failed build, if one was approved and queued: a job stored as its
 * retry, or titled "Retry #<id>…" (only the owner's approval queues one). A superseded build is never offered or
 * shipped, so the failed one can't go out by mistake once its fix is on the way.
 */
export function supersededBy(se: Pick<SelfEdit, "result" | "shipped">, db: DB, id: string): string | undefined {
  if (!failed(se, db, id)) return undefined;
  return jobIds(db)
    .filter((j) => Number(j) > Number(id))
    .reverse()
    .find((j) => retryOf(db, j) === id);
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

/**
 * code_change_request takes the number of the edit it retries, and stores the link once the retry
 * is queued, so nothing has to be read back from titles. The approval says which edit it is.
 * Wrapped here for the same reason as guardSuperseded.
 */
export function linkRetries(def: ToolDef): ToolDef {
  if (def.name !== "code_change_request" || !def.confirm) return def;
  const confirm = def.confirm;
  const of = (i: unknown) => (i as { retry_of?: string }).retry_of;
  return {
    ...def,
    description: `${def.description} When it retries or rebuilds an earlier self-edit or build that didn't ship, pass that one's number as retry_of.`,
    input: (def.input as z.ZodObject).extend({ retry_of: z.string().regex(/^\d{1,9}$/).optional() }),
    confirm: (i, ctx) => {
      const n = of(i);
      const text = confirm(i, ctx);
      // In the lines above the brief, which the card shows first.
      return n ? text.replace("\n\n", ` Retry of #${n}.\n\n`) : text;
    },
    needsApproval: async (i, ctx) => {
      const n = of(i);
      if (n) {
        if (meta(ctx.db, n).title === undefined) throw new Error(`there's no build #${n} to retry`);
        if (archived(ctx.db, n)) throw new Error(`#${n} is archived, so it isn't retried; the owner can unarchive it on its review page first`);
        if (ctx.selfEdit?.projectOf(n) !== (i as { app?: string }).app) throw new Error(`#${n} isn't a build of the same app, so this can't be its retry`);
        if (ctx.selfEdit?.shipped(n)?.status === "shipped") throw new Error(`#${n} shipped, so there's nothing to retry; leave retry_of out`);
      }
      return def.needsApproval ? def.needsApproval(i, ctx) : true;
    },
    run: async (i, ctx) => {
      const out = await def.run(i, ctx);
      const n = of(i);
      if (n) setRetryOf(ctx.db, String((out as { id: number }).id), n);
      return out;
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
    const found = this.se.result(id);
    // Killed by a restart: its result still says building, and never got the builder's own word for that.
    const result = found?.status === "building" && interrupted(this.db, id) ? { ...found, stage: `interrupted during ${found.stage ?? "its first step"}` } : found;
    const siblings = [];
    if (result?.base) {
      for (const j of jobIds(this.db).slice(0, 30)) {
        if (j === id) continue;
        const o = this.se.result(j);
        if (!o || o.base !== result.base || o.status === "building") continue;
        siblings.push({ id: j, files: o.files ?? [], failingTests: failingTests(this.se.log(j, "test", LOG_MAX)), tests: o.tests, typecheck: o.typecheck, failingEvals: failingEvals(this.se.log(j, "eval")) });
      }
    }
    return {
      id,
      app: this.se.appOf(id)?.title,
      title: m.title ?? "",
      request: m.request ?? "",
      result,
      ship,
      timedOut: timedOut(this.db, id),
      files: result?.files ?? [],
      logs: { test: this.se.log(id, "test", LOG_MAX), testMain: this.se.log(id, "test-main", LOG_MAX), typecheck: this.se.log(id, "typecheck"), eval: this.se.log(id, "eval"), shipVerify: this.se.log(id, "ship-verify", LOG_MAX), claude: this.se.log(id, "claude") },
      siblings,
      proposals: Number(kvGet(this.db, `selfedit.retry_proposals.${lineageRoot(this.db, id)}`) ?? "0"),
    };
  }

  /**
   * Diagnose a failed build or ship, once per outcome (a timed-out build that later finishes
   * failed, or a ship retried after a failure, doesn't get a second proposal for the same
   * thing). Returns undefined when it was already diagnosed, or isn't a failure. `again`: the
   * owner asked (the review page's button), for one diagnosed before diagnoses were kept.
   */
  diagnose(id: string, ship?: ShipStatus, again = false): { diagnosis: Diagnosis; input: FailureInput } | undefined {
    if (ship && ship.status !== "failed" && ship.status !== "rolled_back") return undefined;
    const key = ship ? `selfedit.diagnosed.ship.${id}.${ship.at}` : `selfedit.diagnosed.build.${id}`;
    if (kvGet(this.db, key) && !again) return undefined;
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
   * Returns the lines for the owner and an event for the model, or undefined if already done
   * or the owner archived the build.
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
      again?: boolean;
    },
  ): { text: string; event: string; code?: string; diagnosis: Diagnosis } | undefined {
    if (archived(this.db, id)) return undefined;
    const out = this.diagnose(id, ship, deps.again);
    if (!out) return undefined;
    const { diagnosis: d, input } = out;
    const link = deps.publish(`${this.se.label(id)}: diagnosis`, diagnosisPage(d, input));
    let text = diagnosisText(d, link);
    let code: string | undefined;
    const p = d.proposal;
    const project = this.se.projectOf(id);
    // A fix for main isn't a retry of this one, so it isn't linked as one.
    const req = p && { title: p.title, request: p.request, ...(project ? { app: project } : {}), ...(p.kind === "fix_main" ? {} : { retry_of: id }) };
    let proposed: string | undefined;
    if (p && req && deps.def?.name === "code_change_request" && deps.def.confirm && deps.def.input.safeParse(req).success) {
      // One fix per broken main, however many builds trip over it.
      const mainKey = p.kind === "fix_main" && input.result?.base ? `selfedit.fix_main.${input.result.base}` : undefined;
      const name = p.kind === "fix_main" ? "fix for main" : p.kind;
      proposed = name;
      if (deps.actions.duplicate(askHash(deps.def.name, req), deps.now)) text += `\nThat ${name} is already waiting for your OK.`;
      else if (mainKey && kvGet(this.db, mainKey)) text += `\nI already proposed a ${name}, after #${kvGet(this.db, mainKey)}.`;
      else {
        const summary = deps.def.confirm(req, deps.ctx);
        code = deps.actions.create(deps.def.name, req, summary, deps.now);
        if (mainKey) kvSet(this.db, mainKey, id);
        // A fix for main isn't a retry of this request, so it doesn't use one up.
        else this.proposed(id);
        const what = p.kind === "fix_main" ? "Proposed fix for main" : p.kind === "requeue" ? "Proposed requeue (same brief as before)" : "Proposed retry";
        // Its own part (PART), so the app shows the batch's card and Signal gets it as written.
        text += `${PART}🔐 Needs your OK (code ${code})\nApproval · waiting on you\n${what}:\n${summary}\n\nReply "yes ${code}" to start it or "no ${code}" to leave it. ${deps.expiry(code)}.`;
      }
    }
    saveDiagnosis(this.db, id, { outcome: outcomeKey(ship), at: deps.now, what: d.what, cause: CAUSE[d.cause], guess: d.guess, evidence: d.evidence, proposed, stopped: d.stopped });
    const event =
      `${this.se.label(id)} ${d.stage} failed; Mormo diagnosed it (${CAUSE[d.cause]}${d.guess ? ", a guess" : ""}) and told the owner` +
      (code ? `, with a proposed ${p!.kind === "fix_main" ? "fix for main" : p!.kind} waiting on their approval (nothing started).` : d.stopped ? `; no retry proposed: ${d.stopped}.` : ".") +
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
