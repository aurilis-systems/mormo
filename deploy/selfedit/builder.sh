#!/usr/bin/env bash
# The self-edit builder. Runs as mormo-builder under mormo-builder.service (sandboxed: no
# access to Mormo's state, secrets, mail or keys). For each queued request: a fresh branch
# from main, Claude Code makes the change, then typecheck, tests and (when the agent or its
# tools changed) the behaviour suite. Writes result.json + diff.patch for Mormo to show.
# It never deploys or pushes: that's the shipper, after the owner approves the exact diff.
set -uo pipefail
JOBS=/var/lib/mormo-jobs
REPO=$HOME/repo
# Claude Code is installed root-owned (setup.sh): the builder can't swap its own binary.
export PATH=/usr/local/lib/mormo-claude/bin:/opt/node/bin:/usr/bin:/bin
export npm_config_update_notifier=false CI=1

# Paths a self-edit may never touch: the pipeline itself, deploy units, host scripts, CI.
FORBIDDEN='^(deploy/|scripts/|\.github/|src/selfedit\.ts$|src/tools/selfedit\.ts$)'
BINARY_OK='^design/.*\.(png|jpe?g|ico|icns)$'

write_result() { # json fields via jq args
  jq -n "$@" > "$out/result.json.new" && chmod 0640 "$out/result.json.new" && mv "$out/result.json.new" "$out/result.json"
}

# Only one builder runs at a time (systemd), so a result still "building" when this is called
# belongs to a build that's dead. Left alone it would say "building" forever.
#   requeue: a ship or a restart stopped it. Drop the partial result, so it builds again.
#   failed:  anything else (timeout, crash). Mormo reports it and offers a retry.
close_dead_builds() { # requeue|failed
  local r id
  for r in "$JOBS"/results/*/result.json; do
    [ "$(jq -r .status "$r" 2>/dev/null)" = building ] || continue
    id=$(basename "$(dirname "$r")")
    [[ "$id" =~ ^[0-9]+$ ]] || continue
    if [ "$1" = requeue ] && [ -e "$JOBS/queue/$id.json" ]; then rm -rf "${JOBS:?}/results/$id"; continue; fi
    out=$JOBS/results/$id
    write_result --arg id "$id" '{id:$id,status:"failed",stage:"interrupted before it finished",finished_at:(now|floor)}'
  done
}

build() {
  local id=$1 req=$2
  local request title base kind target
  request=$(jq -r .request "$req")
  kind=$(jq -r '.kind // "change"' "$req")
  target=$(jq -r '.target // ""' "$req")
  title=$(jq -r '.title // "self-edit"' "$req" | head -c 72)
  cd "$REPO" || return 1
  git fetch -q origin && git checkout -q -f -B "job-$id" origin/main && git clean -q -fdx -e node_modules
  base=$(git rev-parse HEAD)
  npm ci --no-audit --no-fund --silent >"$out/npm.log" 2>&1 || { write_result --arg id "$id" '{id:$id,status:"failed",stage:"npm ci"}'; return; }

  local summary cost
  if [ "$kind" = revert ]; then
    # Undo one shipped self-edit exactly: git revert, no model involved. Same checks after.
    [[ "$target" =~ ^[0-9a-f]{40}$ ]] && git merge-base --is-ancestor "$target" HEAD \
      || { write_result --arg id "$id" '{id:$id,status:"failed",stage:"revert: that commit isnt on main"}'; return; }
    git revert --no-commit "$target" >"$out/revert.log" 2>&1 \
      || { git revert --abort 2>/dev/null; write_result --arg id "$id" '{id:$id,status:"failed",stage:"revert: conflicts with later changes"}'; return; }
    summary="Reverts commit ${target:0:7} exactly (git revert). $request"
    cost=0
  else
  local prompt
  prompt=$(cat <<EOF
You are changing the code of Mormo, the owner's personal agent (this repository). The owner asked, in their own words, relayed by Mormo:

---
$request
---

Make that change, and only that. Follow the code's existing style and comments (plain, precise; comments say why). Keep security properties intact: approvals stay code-checked, untrusted content stays wrapped, nothing private leaves the server. Don't touch deploy/, scripts/, .github/, src/selfedit.ts or src/tools/selfedit.ts: those are refused automatically. Add or update tests in test/ for what you change. Run \`npm run typecheck\` and \`npm test\` and fix what fails. Don't commit; the build system does.

Finish with a short summary for the owner (3-6 lines, plain text): what changed, which files, how you tested it, anything they should know.
EOF
)
  timeout -k 30 45m claude -p "$prompt" \
    --output-format json --model claude-opus-5-5 --max-budget-usd 8 --no-session-persistence \
    --permission-mode acceptEdits \
    --allowedTools "Read" "Edit" "Write" "Glob" "Grep" "Bash(npm run typecheck)" "Bash(npm test)" "Bash(npm test:*)" "Bash(npx tsx --test:*)" "Bash(git diff:*)" "Bash(git status)" \
    --disallowedTools "WebFetch" "WebSearch" \
    >"$out/claude.json" 2>"$out/claude.err"
  summary=$(jq -r '.result // ""' "$out/claude.json" 2>/dev/null | head -c 4000)
  cost=$(jq -r '.total_cost_usd // 0' "$out/claude.json" 2>/dev/null)
  fi

  git add -A
  if git diff --cached --quiet; then
    write_result --arg id "$id" --arg s "$summary" --argjson c "${cost:-0}" '{id:$id,status:"no_change",summary:$s,cost_usd:$c}'
    return
  fi
  git -c user.name="Mormo builder" -c user.email="builder@mormo.invalid" commit -q -m "$title" -m "Requested by the owner through Mormo (self-edit #$id)." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
  local commit files forbidden
  commit=$(git rev-parse HEAD)
  # No rename detection (a rename would hide the old path) and binary content as text (a NUL
  # byte would otherwise hide a file's contents): the shipper derives the same diff.
  files=$(git diff --no-renames --name-only "$base" "$commit")
  forbidden=$(grep -E "$FORBIDDEN" <<<"$files" || true)
  local binary; binary=$(git diff --no-renames --numstat "$base" "$commit" | awk -F'\t' '$1=="-"{print $3}' | grep -vE "$BINARY_OK" || true)
  [ -n "$binary" ] && forbidden=$(printf '%s\n%s' "$forbidden" "$binary")
  git diff --no-renames --text --full-index "$base" "$commit" > "$out/diff.patch"
  chmod 0640 "$out/diff.patch"

  local tc=pass tests=pass evals=skipped
  if ! git diff --quiet "$base" "$commit" -- package-lock.json; then npm ci --no-audit --no-fund --silent >>"$out/npm.log" 2>&1; fi
  timeout -k 30 10m npm run --silent typecheck >"$out/typecheck.log" 2>&1 || tc=fail
  timeout -k 30 15m npm test >"$out/test.log" 2>&1 || tests=fail
  if [ "$tc" = pass ] && [ "$tests" = pass ] && grep -qE '^src/(agent|tools)/' <<<"$files"; then
    if npm run --silent build >"$out/build.log" 2>&1 && timeout -k 30 30m node dist/eval/run.js >"$out/eval.log" 2>&1; then evals=pass; else evals=fail; fi
  fi
  local status=ready
  [ -n "$forbidden" ] && status=refused
  [ "$status" = ready ] && { [ "$tc" = fail ] || [ "$tests" = fail ] || [ "$evals" = fail ]; } && status=failed
  write_result --arg id "$id" --arg st "$status" --arg base "$base" --arg commit "$commit" --arg branch "job-$id" \
    --arg files "$files" --arg forbidden "$forbidden" --arg tc "$tc" --arg tests "$tests" --arg evals "$evals" \
    --arg s "$summary" --argjson c "${cost:-0}" --arg hash "$(sha256sum "$out/diff.patch" | cut -d' ' -f1)" \
    --arg passed "$(grep -E '^(# |ℹ )pass ' "$out/test.log" | awk '{print $3}' | tail -1)" \
    '{id:$id,status:$st,base:$base,commit:$commit,branch:$branch,files:($files|split("\n")|map(select(.!=""))),forbidden:($forbidden|split("\n")|map(select(.!=""))),typecheck:$tc,tests:$tests,tests_passed:$passed,evals:$evals,summary:$s,cost_usd:$c,diff_hash:$hash,finished_at:(now|floor)}'
}

# ExecStopPost: systemd says how the run ended. A stop (a ship, a reboot) is a "signal"; a clean
# exit has nothing to close.
if [ "${1:-}" = --stopped ]; then
  case "${SERVICE_RESULT:-}" in success|signal) close_dead_builds requeue ;; *) close_dead_builds failed ;; esac
  exit 0
fi

close_dead_builds failed
for req in "$JOBS"/queue/*.json; do
  [ -e "$req" ] || exit 0
  id=$(jq -r .id "$req")
  [[ "$id" =~ ^[0-9]+$ ]] || continue
  out=$JOBS/results/$id
  # Already built (or building): the queue is Mormo's, read-only here; results mark what's done.
  [ -e "$out" ] && continue
  # Inherits setgid mormo-jobs from results/ (setting it here is blocked by RestrictSUIDSGID).
  mkdir -p "$out"
  cp "$req" "$out/request.json"
  jq -n --arg id "$id" '{id:$id,status:"building",started_at:(now|floor)}' > "$out/result.json"
  build "$id" "$out/request.json" || write_result --arg id "$id" '{id:$id,status:"failed",stage:"build"}'
done
