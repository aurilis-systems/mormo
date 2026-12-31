import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

// Runs the self-edit pipeline's real scripts (deploy/selfedit) against throwaway repos, with
// stand-ins for the model, npm and systemd. What they get wrong, nobody else notices: a failed
// build called "no change", a killed ship never mentioned, a deployed commit lost.

const S = resolve("deploy/selfedit");
const missing = ["bash", "git", "jq", "rsync", "timeout", "sha256sum"].filter((c) => spawnSync("sh", ["-c", `command -v ${c}`]).status !== 0);
const opts = { skip: missing.length ? `needs ${missing.join(", ")}` : false };

const json = (f: string) => JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>;

function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pipe-")));
  const p = (...x: string[]) => join(root, ...x);
  for (const d of ["bin", "home", "work", "verify", "jobs/queue", "jobs/results", "jobs/shipped", "jobs/approved", "jobs/repair", "jobs/repaired", "app/dist", "app.prev/dist"]) mkdirSync(p(d), { recursive: true });
  const bin = (name: string, body: string) => {
    writeFileSync(p("bin", name), `#!/bin/bash\n${body}\n`);
    chmodSync(p("bin", name), 0o755);
  };
  const env = {
    PATH: `${p("bin")}${delimiter}${process.env.PATH}`,
    HOME: p("home"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    MORMO_BUILDER_PATH: `${p("bin")}${delimiter}${process.env.PATH}`,
    MORMO_SHIPPER_PATH: `${p("bin")}${delimiter}${process.env.PATH}`,
    MORMO_JOBS: p("jobs"),
    MORMO_SRC: p("src"),
    MORMO_SHIPPER_WORK: p("work"),
    MORMO_APP: p("app"),
    MORMO_LOCK: p("lock"),
    MORMO_BUILDER_REPO: p("home/repo"),
    MORMO_VERIFY: p("verify"),
    MORMO_PUSH_WAIT: "0",
    MORMO_HEALTH_WAIT: "0",
    MORMO_HEALTH_URL: "http://mormo.invalid/healthz",
  };
  const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...a], { cwd, env, encoding: "utf8" }).trim();
  const run = (script: string, args: string[] = [], extra: Record<string, string> = {}) => spawnSync("bash", [join(S, script), ...args], { env: { ...env, ...extra }, encoding: "utf8", timeout: 60_000 });

  // npm: "npm test" runs the repo's own tests.sh, so main and a change can differ.
  // "npm update" and "npm install <package>" change what a test tells them to.
  bin("npm", `case "$*" in *test*) exec sh ./tests.sh;; update*|"install --save-exact"*) [ -f "${p("npm-update.sh")}" ] && exec sh "${p("npm-update.sh")}" "$@";; esac; exit 0`);
  // The host's side: root-only commands do nothing, runuser runs the command as us.
  for (const c of ["chown", "chgrp", "flock", "journalctl", "tailscale", "curl"]) bin(c, "exit 0");
  bin("systemctl", `echo "$*" >>"${p("systemctl.log")}"; exit 0`);
  bin("runuser", `while [ "$1" != -- ]; do shift; done; shift; exec "$@"`);
  bin("systemd-run", `mkdir -p "${p("verify/src/dist")}" "${p("verify/src/design")}"; cd "${p("verify/src")}"; echo newer >dist/main.js; touch package.json package-lock.json config.example.toml`);

  mkdirSync(p("seed"));
  git(p("seed"), "init", "-q", "-b", "main");
  writeFileSync(p("seed/tests.sh"), "echo '# pass 3'\n");
  writeFileSync(p("seed/a.txt"), "a\n");
  writeFileSync(p("seed/CHANGELOG.md"), "# Changelog\n\n## Unreleased\n\n## 0.2.0 (2026-12-31)\n\n- First.\n");
  writeFileSync(p("seed/package.json"), `${JSON.stringify({ name: "mormo", version: "0.2.0", dependencies: { left: "1.0.0" } }, null, 2)}\n`);
  writeFileSync(p("seed/package-lock.json"), `${JSON.stringify({ name: "mormo", version: "0.2.0", packages: { "": { name: "mormo", version: "0.2.0" }, "node_modules/left": { version: "1.0.0" } } }, null, 2)}\n`);
  git(p("seed"), "add", "-A");
  git(p("seed"), "commit", "-q", "-m", "first");
  git(root, "clone", "-q", "--bare", "seed", "origin.git");
  git(root, "clone", "-q", "origin.git", "src");
  git(root, "clone", "-q", "origin.git", "home/repo");
  writeFileSync(p("app/dist/main.js"), "old\n");

  const queue = (id: string) => writeFileSync(p("jobs/queue", `${id}.json`), JSON.stringify({ id, title: "A change", request: "Please change it." }));
  const result = (id: string) => json(p("jobs/results", id, "result.json"));
  const shipped = (id: string) => json(p("jobs/shipped", `${id}.json`));
  /** The model: what it does to the repo, the result event it ends on, and its exit code. */
  const model = (edit: string, event: object, exit = 0) => bin("claude", `${edit}\necho '{"type":"assistant","message":{}}'\necho '${JSON.stringify({ type: "result", ...event })}'\nexit ${exit}`);
  const done = { subtype: "success", is_error: false, result: "Changed it.", total_cost_usd: 1 };
  /** A finished build the owner approved. */
  const approved = (id: string) => {
    model(`echo ${id} >>a.txt`, done);
    queue(id);
    run("builder.sh");
    const r = result(id);
    assert.equal(r.status, "ready");
    assert.equal(createHash("sha256").update(readFileSync(p("jobs/results", id, "diff.patch"))).digest("hex"), r.diff_hash);
    writeFileSync(p("jobs/approved", `${id}.json`), JSON.stringify({ id, diff_hash: r.diff_hash }));
    return r.commit as string;
  };
  return { p, bin, git, run, queue, result, shipped, model, done, approved };
}

test("builder: a failed or cut-off model run is a failure with its reason, never no change or ready", opts, () => {
  const w = world();
  // What the CLI really prints at the account's limit: "success" as subtype, is_error true.
  w.model(":", { subtype: "success", is_error: true, result: "API Error: 400 You have reached your specified API usage limits." }, 1);
  w.queue("1");
  w.run("builder.sh");
  assert.deepEqual([w.result("1").status, w.result("1").stage], ["failed", "the model run: the Anthropic account is at its spend limit or out of credit"]);

  // Out of budget with half a change made, and the checks would pass on it.
  w.model("echo half >>a.txt", { subtype: "error_max_budget_usd", is_error: true, errors: ["Reached maximum budget ($8)"] }, 1);
  w.queue("2");
  w.run("builder.sh");
  const r = w.result("2");
  assert.deepEqual([r.status, r.stage], ["failed", "the model run: reached its $8 budget"]);
  assert.match(String(r.commit), /^[0-9a-f]{40}$/, "the half-made change is kept for a retry to start from");

  // Finished, and decided nothing needed changing.
  w.model(":", w.done);
  w.queue("3");
  w.run("builder.sh");
  assert.equal(w.result("3").status, "no_change");
});

test("builder: says which step it's on, and what a killed build had got to", opts, () => {
  const w = world();
  w.model(`cp "${w.p("jobs/results/1/result.json")}" "${w.p("seen.json")}"; echo x >>a.txt`, w.done);
  w.queue("1");
  w.run("builder.sh");
  assert.equal(w.result("1").status, "ready");
  const seen = json(w.p("seen.json"));
  assert.deepEqual([seen.status, seen.stage, seen.stage_limit_s], ["building", "writing the change", 45 * 60]);
  assert.ok(seen.stage_at && seen.started_at && seen.base);

  writeFileSync(w.p("jobs/results/1/result.json"), JSON.stringify({ ...seen, stage: "tests" }));
  w.run("builder.sh", ["--stopped"], { SERVICE_RESULT: "timeout" });
  const r = w.result("1");
  assert.deepEqual([r.status, r.stage, r.base], ["failed", "interrupted during tests", seen.base]);
});

test("builder: failing tests are run again on main without the change", opts, () => {
  const w = world();
  const failing = "echo 'not ok 1 - clock: day marker'; exit 1\n";
  // The change breaks them.
  w.model(`printf '%s' "${failing.trim()}" >tests.sh`, w.done);
  w.queue("1");
  w.run("builder.sh");
  assert.deepEqual([w.result("1").status, w.result("1").tests, w.result("1").main_tests], ["failed", "fail", "pass"]);

  // They were broken already.
  writeFileSync(w.p("seed/tests.sh"), failing);
  w.git(w.p("seed"), "commit", "-qam", "break");
  w.git(w.p("seed"), "push", "-q", w.p("origin.git"), "main");
  w.model("echo x >>a.txt", w.done);
  w.queue("2");
  w.run("builder.sh");
  const r = w.result("2");
  assert.deepEqual([r.status, r.tests, r.main_tests], ["failed", "fail", "fail"]);
  assert.match(readFileSync(w.p("jobs/results/2/test-main.log"), "utf8"), /day marker/);
});

test("builder: a package update runs npm, not the model, and pins what it installed", opts, () => {
  const w = world();
  w.model("echo the model ran >>a.txt", { subtype: "success", result: "x" });
  mkdirSync(w.p("seed/src"));
  writeFileSync(w.p("seed/src/pdf-export.ts"), `  "bloodpdf.wasm": { type: "application/wasm", sha256: "${"0".repeat(64)}" },\n  "index.mjs": { type: "text/javascript", sha256: "${"1".repeat(64)}" },\n`);
  writeFileSync(w.p("seed/.gitignore"), "node_modules\n");
  w.git(w.p("seed"), "add", "-A");
  w.git(w.p("seed"), "commit", "-q", "-m", "pins");
  w.git(w.p("seed"), "push", "-q", w.p("origin.git"), "main");
  writeFileSync(w.p("npm-update.sh"), `echo "$@" >>"${w.p("npm.log")}"; mkdir -p node_modules/bloodpdf; echo '{"version":"1.2.3"}' >node_modules/bloodpdf/package.json; echo new wasm >node_modules/bloodpdf/bloodpdf.wasm; echo new js >node_modules/bloodpdf/index.mjs; sed 's/1.0.0/1.1.0/' package-lock.json >l; mv l package-lock.json\n`);
  writeFileSync(w.p("jobs/queue/1.json"), JSON.stringify({ id: "1", title: "Update npm packages", request: "x", kind: "update" }));
  const out = w.run("builder.sh");
  const r = w.result("1");
  assert.deepEqual(r.files, ["CHANGELOG.md", "package-lock.json", "package.json", "src/pdf-export.ts"], `${out.stderr}${JSON.stringify(r)}`);
  const sha = (t: string) => createHash("sha256").update(t).digest("hex");
  const diff = readFileSync(w.p("jobs/results/1/diff.patch"), "utf8");
  assert.ok(diff.includes(sha("new wasm\n")) && diff.includes(sha("new js\n")));
  for (const l of readFileSync(w.p("npm.log"), "utf8").trim().split("\n")) assert.match(l, /--ignore-scripts.*--before=\d{4}-/, "no install scripts, and nothing published in the last days");

  // Something here is newer than the wait allows: nothing to do yet, not a failure.
  writeFileSync(w.p("npm-update.sh"), "rm -rf node_modules; echo 'npm error code ETARGET' >&2; exit 1\n");
  writeFileSync(w.p("jobs/queue/2.json"), JSON.stringify({ id: "2", title: "Update npm packages", request: "x", kind: "update" }));
  w.run("builder.sh");
  assert.equal(w.result("2").status, "no_change", JSON.stringify(w.result("2")));
});

test("builder: a package's new major is installed first, then the model adapts the code to it", opts, () => {
  const w = world();
  const done = JSON.stringify({ type: "result", ...w.done });
  w.bin("claude", `printf '%s\\n' "$@" >"${w.p("asked.txt")}"; cp package.json "${w.p("saw.json")}"; echo adapted >>a.txt; echo '${done}'`);
  w.bin("npm", `case "$*" in *test*) exec sh ./tests.sh;; "install --ignore-scripts"*) echo "$*" >"${w.p("npm.log")}"; sed 's/"left": "1.0.0"/"left": "2.1.0"/' package.json >p; mv p package.json;; "run --silent build"*) mkdir -p dist/eval; echo >dist/eval/run.js;; esac; exit 0`);
  const queue = (id: string, target: string) => writeFileSync(w.p("jobs/queue", `${id}.json`), JSON.stringify({ id, title: "Move left to version 2", request: "It moved.", kind: "major", target, model: "claude-opus-7-1" }));
  queue("1", "left@2.1.0");
  const out = w.run("builder.sh");
  const r = w.result("1");
  assert.deepEqual([r.status, r.evals], ["ready", "pass"], `${out.stderr}${JSON.stringify(r)}`);
  assert.match(readFileSync(w.p("npm.log"), "utf8"), /--ignore-scripts.* left@2\.1\.0$/m);
  assert.match(readFileSync(w.p("saw.json"), "utf8"), /"left": "2\.1\.0"/, "there before the model starts");
  assert.match(readFileSync(w.p("asked.txt"), "utf8"), /--model\nclaude-opus-7-1\n/, "written by the model Mormo names");
  assert.match(w.git(w.p("home/repo"), "log", "-1", "--format=%B", "job-1"), /Co-Authored-By: Claude Opus 7\.1 </);
  queue("2", "left@2.1.0; touch /tmp/x");
  queue("3", "node@99.1.0");
  w.run("builder.sh");
  assert.equal(w.result("2").stage, "major: not a package and version");
  assert.equal(w.result("3").stage, "major: node 99.1.0 isn't on the server");
  // Node itself: tested on the new one, then on the one still in use when it ships.
  mkdirSync(w.p("nodes/node-v99.1.0/bin"), { recursive: true });
  writeFileSync(w.p("nodes/node-v99.1.0/bin/node"), `#!/bin/bash\n[ "$1" = -v ] && echo v99.1.0 || exec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  w.bin("npm", `case "$*" in test) node -v >>"${w.p("tested.txt")}"; exec sh ./tests.sh;; "run --silent build"*) mkdir -p dist/eval; echo >dist/eval/run.js;; esac; exit 0`);
  queue("4", "node@99.1.0");
  w.run("builder.sh", [], { MORMO_NODES: w.p("nodes") });
  assert.equal(w.result("4").status, "ready", JSON.stringify(w.result("4")));
  assert.deepEqual(readFileSync(w.p("tested.txt"), "utf8").trim().split("\n"), ["v99.1.0", process.version]);
  assert.equal(JSON.parse(w.git(w.p("home/repo"), "show", "job-4:package.json")).mormo.node, 99);
});

test("versions: every self-edit gets one with its changelog section, a tag when it ships, and a revert goes on up", opts, () => {
  const w = world();
  const line = (h: string, t: string) => `awk '{print} /^## Unreleased/{print "\\n### ${h}\\n\\n- ${t}"}' CHANGELOG.md >c; mv c CHANGELOG.md`;
  const ship = (id: string, edit: string, more: object = {}) => {
    w.model(edit, w.done);
    writeFileSync(w.p("jobs/queue", `${id}.json`), JSON.stringify({ id, title: `Change ${id}`, request: "x", ...more }));
    const out = w.run("builder.sh");
    const r = w.result(id);
    assert.equal(r.status, "ready", `${out.stderr}${JSON.stringify(r)}`);
    writeFileSync(w.p("jobs/approved", `${id}.json`), JSON.stringify({ id, diff_hash: r.diff_hash }));
    w.run("shipper.sh");
    assert.equal(w.shipped(id).status, "shipped", JSON.stringify(w.shipped(id)));
    return r.commit as string;
  };
  const at = (what: string) => w.git(w.p("origin.git"), "show", what);
  const bump = "sed -i.bak 's/1\\.0\\.0/1.4.0/' package.json package-lock.json; rm -f *.bak";
  const first = ship("1", `echo new >b.txt; ${bump}; ${line("Added", "A thing (#1)")}`);
  assert.equal(JSON.parse(at("v0.3.0:package.json")).version, "0.3.0", "something new is a minor");
  assert.equal(w.git(w.p("origin.git"), "rev-parse", "v0.3.0^{commit}"), first);
  assert.match(at("main:CHANGELOG.md"), /^# Changelog\n\n## Unreleased\n\n## 0\.3\.0 \(\d{4}-\d\d-\d\d\)\n\n### Added\n\n- A thing \(#1\)\n\n## 0\.2\.0 /);
  ship("2", `echo more >>a.txt; ${line("Fixed", "A bug (#2)")}`);
  ship("3", "echo inside >>a.txt");
  assert.match(at("v0.3.2:CHANGELOG.md"), /## 0\.3\.2 .*\n\n### Internal\n\n- Change 3 \(#3\)\n\n## 0\.3\.1 .*\n\n### Fixed\n\n- A bug \(#2\)/);

  ship("4", ":", { title: "Revert self-edit #1", kind: "revert", target: first });
  assert.equal(w.git(w.p("origin.git"), "ls-tree", "--name-only", "main", "b.txt"), "", "what it added is gone");
  const lock = JSON.parse(at("v0.3.3:package-lock.json"));
  assert.deepEqual([lock.version, lock.packages[""].version, lock.packages["node_modules/left"].version, JSON.parse(at("main:package.json")).dependencies.left], ["0.3.3", "0.3.3", "1.0.0", "1.0.0"], "the package it moved is back, the version isn't");
  assert.match(at("main:CHANGELOG.md"), /- Revert self-edit #1 \(#4\)[\s\S]*- A thing \(#1\)/, "and the history stays");
});

test("shipper: a push that fails is reported, holds later builds, and is retried", opts, () => {
  const w = world();
  const commit = w.approved("1");
  const hook = w.p("origin.git/hooks/pre-receive");
  writeFileSync(hook, "#!/bin/sh\necho 'error: no pushes now' >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  w.run("shipper.sh");
  const s = w.shipped("1");
  assert.deepEqual([s.status, s.push], ["shipped", "failed"]);
  assert.match(String(s.detail), /not on GitHub: .*(error|rejected)/);
  assert.equal(readFileSync(w.p("app/dist/main.js"), "utf8"), "newer\n", "deployed all the same");

  // The next build would start from a main without it, and shipping that would undo it.
  assert.notEqual(w.run("refresh-src.sh").status, 0);
  assert.equal(w.git(w.p("src"), "rev-parse", "main"), commit, "the deployed commit is still in the checkout");

  rmSync(hook);
  const again = w.run("refresh-src.sh");
  assert.equal(again.status, 0, again.stderr);
  assert.equal(w.git(w.p("origin.git"), "rev-parse", "main"), commit);
  assert.equal(w.shipped("1").push, undefined);
  assert.match(String(w.shipped("1").detail), /retried push reached GitHub/);
});

test("shipper: a ship killed midway is reported, and undone if it was deploying", opts, () => {
  const w = world();
  w.approved("1");
  const real = readFileSync(w.p("bin/systemd-run"), "utf8");
  w.bin("systemd-run", "kill -9 $PPID");
  w.run("shipper.sh");
  assert.equal(existsSync(w.p("jobs/shipped/1.json")), false);
  assert.equal(json(w.p("jobs/shipped/current.json")).step, "re-running the checks");
  w.run("shipper.sh", ["--stopped"]);
  assert.deepEqual([w.shipped("1").status, w.shipped("1").again], ["failed", true]);
  assert.match(String(w.shipped("1").detail), /cut off while re-running the checks; nothing was deployed/);
  assert.equal(existsSync(w.p("jobs/shipped/current.json")), false);

  // Approved again, and killed with the new version already copied in.
  writeFileSync(w.p("bin/systemd-run"), real);
  const systemctl = readFileSync(w.p("bin/systemctl"), "utf8");
  w.bin("systemctl", `[ "$*" = "restart mormo" ] && kill -9 $PPID; exit 0`);
  writeFileSync(w.p("jobs/approved/1.json"), JSON.stringify({ id: "1", diff_hash: w.result("1").diff_hash }));
  w.run("shipper.sh");
  assert.equal(readFileSync(w.p("app/dist/main.js"), "utf8"), "newer\n");
  writeFileSync(w.p("bin/systemctl"), systemctl);
  // A reboot skips --stopped: the builder's timer runs this next.
  w.run("refresh-src.sh");
  assert.equal(w.shipped("1").status, "rolled_back");
  assert.equal(readFileSync(w.p("app/dist/main.js"), "utf8"), "old\n");
  assert.match(readFileSync(w.p("systemctl.log"), "utf8"), /^restart mormo$/m);
});

test("repair: only what's on the list runs, only on the build that was named, and every request gets an answer", opts, () => {
  const w = world();
  // Units are "active" unless a test says otherwise; what's asked of systemd is written down.
  const units = (state: string) => w.bin("systemctl", `if [ "$1" = show ]; then echo ${state}; else echo "$*" >>"${w.p("systemctl.log")}"; fi`);
  units("activating");
  w.bin("journalctl", `echo "log of $2"`);
  const now = () => Math.floor(Date.now() / 1000);
  let n = 0;
  const ask = (req: unknown) => {
    rmSync(w.p("systemctl.log"), { force: true });
    const id = `req${String(++n).padStart(9, "0")}`;
    writeFileSync(w.p("jobs/repair", `${id}.json`), typeof req === "string" ? req : JSON.stringify({ at: now(), ...(req as object) }));
    w.run("repair.sh");
    assert.deepEqual(readdirSync(w.p("jobs/repair")), [], "taken, whatever it said");
    const ran = existsSync(w.p("systemctl.log")) ? readFileSync(w.p("systemctl.log"), "utf8").trim().split("\n") : [];
    return { id, ran, ...json(w.p("jobs/repaired", `${id}.json`)) } as { id: string; ran: string[]; status: string; detail: string };
  };
  mkdirSync(w.p("jobs/results/7"));
  writeFileSync(w.p("jobs/results/7/result.json"), JSON.stringify({ id: "7", status: "building" }));
  w.queue("7");

  assert.deepEqual(ask({ action: "run_queue" }).ran, ["start --no-block mormo-builder.service"]);
  assert.deepEqual(ask({ action: "restart_research" }).ran, ["restart mormo-research.service"]);
  assert.deepEqual(ask({ action: "restart_build", build: "7" }).ran, ["stop mormo-builder.service", "start --no-block mormo-builder.service"]);
  assert.ok(existsSync(w.p("jobs/queue/7.json")), "still queued, so it builds again");

  // Refused, with nothing run: another build, a finished one, no approved ship, an old request, and anything made up.
  const no = [
    { action: "restart_build", build: "8" },
    { action: "give_up_build" },
    { action: "give_up_build", build: "7; reboot" },
    { action: "give_up_build", build: "../../7" },
    { action: "start_ship" },
    { action: "restart_research", at: now() - 3600 },
    { action: "restart_research; reboot" },
    { action: "stop_ship" },
    "not json",
  ];
  for (const req of no) {
    const r = ask(req);
    assert.deepEqual([r.status, r.ran], ["refused", []], JSON.stringify(req));
  }
  assert.ok(existsSync(w.p("jobs/queue/7.json")));

  units("inactive");
  assert.deepEqual([ask({ action: "restart_build", build: "7" }).status, existsSync(w.p("systemctl.log"))], ["refused", false], "a dead build isn't restarted, it's closed by the next run");
  writeFileSync(w.p("jobs/approved/7.json"), "{}");
  assert.deepEqual(ask({ action: "start_ship" }).ran, ["reset-failed mormo-shipper.service", "start --no-block mormo-shipper.service"]);
  units("activating");
  assert.equal(ask({ action: "give_up_build", build: "7" }).status, "done");
  assert.equal(existsSync(w.p("jobs/queue/7.json")), false, "so the builder closes it as failed");

  const log = ask({ action: "log_research" });
  assert.equal(readFileSync(w.p("jobs/repaired", `${log.id}.log`), "utf8"), "log of mormo-research.service\n");
  // A link isn't followed, and a name that isn't a request id is dropped.
  writeFileSync(w.p("other.json"), JSON.stringify({ action: "run_queue", at: now() }));
  symlinkSync(w.p("other.json"), w.p("jobs/repair/aaaaaaaaaaaa.json"));
  writeFileSync(w.p("jobs/repair/$(reboot).json"), JSON.stringify({ action: "run_queue", at: now() }));
  rmSync(w.p("systemctl.log"), { force: true });
  w.run("repair.sh");
  assert.equal(existsSync(w.p("systemctl.log")), false);
  assert.ok(existsSync(w.p("other.json")));
});
