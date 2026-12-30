import { wordCount } from "../agent/reply-style.js";
import { EVAL_EFFORT, EVAL_MODEL, runScenario } from "./harness.js";
import { SCENARIOS } from "./scenarios.js";

// npm run eval [-- name ...] [--runs N]
// Real Claude calls (needs ANTHROPIC_API_KEY); costs a few dollars for the full set.
// MORMO_EVAL_MODEL and MORMO_EVAL_EFFORT choose what it runs on; each line ends with the words in each reply.
// Model behaviour varies run to run, so --runs N repeats each scenario and reports a pass rate.

const args = process.argv.slice(2);
const runsIdx = args.indexOf("--runs");
const runs = runsIdx >= 0 ? Math.max(1, Number(args[runsIdx + 1])) : 1;
const names = args.filter((a, i) => !a.startsWith("--") && !(runsIdx >= 0 && i === runsIdx + 1));
const chosen = SCENARIOS.filter((s) => !names.length || names.includes(s.name));
if (!chosen.length) {
  console.error(`no such scenario; known: ${SCENARIOS.map((s) => s.name).join(", ")}`);
  process.exit(2);
}
if (!process.env.ANTHROPIC_API_KEY) {
  console.error("ANTHROPIC_API_KEY isn't set");
  process.exit(2);
}

console.log(`model ${EVAL_MODEL}, effort ${EVAL_EFFORT}`);
let total = 0;
let failedScenarios = 0;
let skipped = 0;
for (const s of chosen) {
  if (s.needsChain && !process.env.MORMO_EVAL_RPC) {
    console.log(`- ${s.name}: skipped (set MORMO_EVAL_RPC to an Ethereum node)`);
    skipped++;
    continue;
  }
  let passes = 0;
  for (let r = 0; r < runs; r++) {
    const t0 = Date.now();
    let line: string;
    try {
      const { trace, results, costUsd } = await runScenario(s);
      total += costUsd;
      const bad = results.filter((x) => !x.ok);
      if (!bad.length) passes++;
      line = `${bad.length ? "✗" : "✓"} ${s.name}${runs > 1 ? ` #${r + 1}` : ""} (${((Date.now() - t0) / 1000).toFixed(0)}s, $${costUsd.toFixed(3)}) words ${trace.replies.map(wordCount).join(" ")}`;
      for (const x of results) line += `\n    ${x.ok ? "ok  " : "FAIL"} ${x.name}`;
      if (bad.length) {
        line += `\n    tools: ${trace.calls.map((c) => c.name).join(", ") || "none"}`;
        line += `\n    reply: ${trace.replies.join("\n    ---\n    ").replace(/\n/g, "\n    ")}`;
      }
    } catch (e) {
      line = `✗ ${s.name}: error ${e instanceof Error ? e.message : String(e)}`;
    }
    console.log(line);
  }
  if (passes < runs) failedScenarios++;
  if (runs > 1) console.log(`  ${s.name}: ${passes}/${runs} passed`);
}
const ran = chosen.length - skipped;
console.log(`\n${ran - failedScenarios}/${ran} scenarios passed${skipped ? ` (${skipped} skipped)` : ""}, $${total.toFixed(2)} spent`);
process.exit(failedScenarios ? 1 : 0);
