# Builder access to pasiphae00/aurilis-core (apply by hand)

The owner asked that the self-edit builder be able to clone pasiphae00/aurilis-core, work on a
branch, push it and open a pull request, never merge, with no access to any other repo.
Everything that decides what the builder may run and which credentials it holds is in files a
self-edit may not change, so this lists the edits for the owner to make on the host and on
GitHub. Nothing was changed in code.

## Where it's configured today

- `deploy/selfedit/builder.sh` line 57–62: the `claude -p` call. `--allowedTools` is the whole
  command allowlist (`npm run typecheck`, `npm test`, `npx tsx --test`, `git diff`, `git status`);
  anything else, including `git clone`, `git ls-remote` and `gh`, gets "This command requires
  approval" and, with no one to approve in `-p` mode, is refused.
- `deploy/selfedit/mormo-builder.service`: the sandbox. Internet is already allowed (only private
  ranges are denied), `/var/lib/mormo-builder` is writable, `/etc/mormo-builder` is readable. The
  builder has no GitHub credentials at all: its checkout is cloned from the local
  `/var/lib/mormo-src`, which root refreshes with the shipper's key (`refresh-src.sh`).
- `deploy/selfedit/setup.sh`: creates `/etc/mormo-builder/env` (API key only) and the users.
- `src/selfedit.ts` / `src/tools/selfedit.ts`: how Mormo queues a job (`kind` is only `change` or
  `revert`) and reads the result.

## Design, and why

Adding `Bash(git push:*)` or `Bash(gh:*)` to `--allowedTools` is not a real boundary: the builder
runs arbitrary code by design (`npm test`, npm install scripts), so anything it can read, that
code can use. So the limits have to sit where the builder can't move them:

1. **GitHub enforces "one repo, no merge, no force-push"**, through what the credentials can do.
   - A deploy key on aurilis-core: SSH push to that one repo, nothing else.
   - A fine-grained token for aurilis-core only, with Pull requests: write and Contents:
     read-only. That opens PRs; merging a PR needs Contents: write, so it can't merge.
   - A ruleset that confines the deploy key to `mormo/*` branches and blocks force-pushes and
     deletions, so it can't push to main or rewrite anything.
2. **The builder script, not the model, does the git network work.** Claude keeps the same tool
   list as now (it never gets push or gh); `builder.sh` clones, branches, commits, pushes with no
   `--force`, and runs `gh pr create`. The script never calls `gh pr merge`.
3. **Mormo's own pipeline is untouched.** These credentials have no access to
   pasiphae-mormo; aurilis jobs end in a new status `pr_opened`, which the shipper refuses (it
   only ships `ready`), so nothing reaches Mormo's deploy except through the existing approval of
   the exact diff.

Known tradeoff: any builder job (including a Mormo self-edit's `npm test`) runs as the same user
and could read these two credentials. What it could do with them is bounded by point 1: push a
`mormo/*` branch to aurilis-core or open a PR there. The owner still reviews and merges every PR.

## 1. GitHub (owner, in the web UI)

On **pasiphae00/aurilis-core**:

1. Settings → Deploy keys → Add deploy key. Title `mormo-builder`, key = the public key printed by
   setup.sh (step 2), **Allow write access: on**.
2. Settings → Rules → Rulesets → New branch ruleset, name `mormo-builder-limits`, enforcement
   Active:
   - Bypass list: Repository admin (the owner). **Do not add deploy keys.**
   - Target branches: Include all branches; Exclude by pattern `mormo/**`.
   - Rules: Restrict creations, Restrict updates, Restrict deletions, Block force pushes.
3. A second branch ruleset `mormo-branches`, Active, no bypass, target `mormo/**`, rules:
   Restrict deletions, Block force pushes.

On your account: Settings → Developer settings → Fine-grained tokens → Generate:
- Resource owner `pasiphae00`, Repository access: **Only select repositories → aurilis-core**.
- Repository permissions: **Pull requests: Read and write**, **Contents: Read-only**,
  Metadata: Read-only (automatic). Nothing else.
- Expiration: 90 days (renew by rewriting the file in step 2).

## 2. Host: `deploy/selfedit/setup.sh`

After the block that writes `/etc/mormo-builder/env` (after line 55), add:

```bash
# aurilis-core: the builder's own deploy key (write to that one repo, mormo/* branches by
# ruleset) and a fine-grained token (open PRs there, can't merge). Not the shipper's key.
install -d -m 0750 -o root -g mormo-builder /etc/mormo-builder/aurilis
[ -f /etc/mormo-builder/aurilis/deploy_key ] || ssh-keygen -q -t ed25519 -N "" -C "mormo-builder-aurilis@$(hostname -s)" -f /etc/mormo-builder/aurilis/deploy_key
# The same pinned GitHub host key the shipper checked above; the builder can't read /etc/mormo-shipper.
cp /etc/mormo-shipper/known_hosts /etc/mormo-builder/aurilis/known_hosts
chown root:mormo-builder /etc/mormo-builder/aurilis/deploy_key /etc/mormo-builder/aurilis/known_hosts
chmod 0640 /etc/mormo-builder/aurilis/deploy_key /etc/mormo-builder/aurilis/known_hosts
if [ ! -s /etc/mormo-builder/aurilis/gh_token ]; then
  echo; echo "aurilis-core: add this deploy key (allow write), then write the fine-grained token to /etc/mormo-builder/aurilis/gh_token (root:mormo-builder 0640):"
  cat /etc/mormo-builder/aurilis/deploy_key.pub
fi
command -v gh >/dev/null || apt-get install -y -q gh
```

Then run `sudo bash /opt/mormo/deploy/selfedit/setup.sh`, add the key on GitHub, and:

```bash
sudo install -m 0640 -o root -g mormo-builder /dev/stdin /etc/mormo-builder/aurilis/gh_token   # paste token, Ctrl-D
```

`mormo-builder.service` needs **no change**: github.com is on the internet (allowed),
`/etc/mormo-builder` isn't in `InaccessiblePaths`, and the checkout goes in
`/var/lib/mormo-builder` (already writable).

## 3. Host: `deploy/selfedit/builder.sh`

a. After line 16 (`BINARY_OK=…`), add the fixed target. The request never chooses the repo:

```bash
# The one outside repo the builder may work on: push mormo/* branches and open PRs, never merge.
# GitHub enforces the limits (repo-scoped deploy key, PR-only token, rulesets); see docs/archive/aurilis-builder-access.md.
AURILIS_SSH=git@github.com:pasiphae00/aurilis-core.git
AURILIS_DIR=$HOME/aurilis
AURILIS_KEYS=/etc/mormo-builder/aurilis
```

b. Before `build() {` (line 22), add:

```bash
build_aurilis() {
  local id=$1 req=$2 request title branch="mormo/job-$1"
  request=$(jq -r .request "$req")
  title=$(jq -r '.title // "Change from Mormo"' "$req" | head -c 72)
  # Only for these git calls: the builder's aurilis key, the pinned host key, no other config.
  local GSSH="ssh -i $AURILIS_KEYS/deploy_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$AURILIS_KEYS/known_hosts"
  if [ ! -d "$AURILIS_DIR/.git" ]; then
    GIT_SSH_COMMAND="$GSSH" git clone -q "$AURILIS_SSH" "$AURILIS_DIR" 2>"$out/git.log" \
      || { write_result --arg id "$id" '{id:$id,status:"failed",stage:"aurilis clone"}'; return; }
  fi
  cd "$AURILIS_DIR" || return 1
  git remote set-url origin "$AURILIS_SSH"
  GIT_SSH_COMMAND="$GSSH" git fetch -q origin 2>>"$out/git.log" && git checkout -q -f -B "$branch" origin/HEAD && git clean -q -fdx \
    || { write_result --arg id "$id" '{id:$id,status:"failed",stage:"aurilis fetch"}'; return; }
  local base; base=$(git rev-parse HEAD)
  # Its dependencies, so its own tests can run (registry only, as for Mormo's builds).
  if [ -f package-lock.json ]; then
    npm ci --no-audit --no-fund --silent >"$out/npm.log" 2>&1 || { write_result --arg id "$id" '{id:$id,status:"failed",stage:"aurilis npm ci"}'; return; }
  fi

  local prompt
  prompt=$(cat <<EOF
You are changing pasiphae00/aurilis-core, the owner's public repository (this checkout). The owner asked, in their own words, relayed by Mormo:

---
$request
---

Make that change, and only that. Follow the repo's existing style. This repo is public: put nothing private in it (no keys, addresses, names or anything from Mormo's server). Run its typecheck and tests if it has them (npm run typecheck, npm test) and fix what fails. Don't commit or push; the build system does, and opens a pull request for the owner to review.

Finish with a short summary for the pull request (3-6 lines, plain text): what changed, which files, how you tested it.
EOF
)
  # Same tools as a Mormo self-edit: the model never gets git push or gh.
  timeout 45m claude -p "$prompt" \
    --output-format json --model claude-opus-5-5 --max-budget-usd 8 --no-session-persistence \
    --permission-mode acceptEdits \
    --allowedTools "Read" "Edit" "Write" "Glob" "Grep" "Bash(npm run typecheck)" "Bash(npm test)" "Bash(npm test:*)" "Bash(git diff:*)" "Bash(git status)" \
    --disallowedTools "WebFetch" "WebSearch" \
    >"$out/claude.json" 2>"$out/claude.err"
  local summary cost
  summary=$(jq -r '.result // ""' "$out/claude.json" 2>/dev/null | head -c 4000)
  cost=$(jq -r '.total_cost_usd // 0' "$out/claude.json" 2>/dev/null)

  git add -A
  if git diff --cached --quiet; then
    write_result --arg id "$id" --arg s "$summary" --argjson c "${cost:-0}" '{id:$id,status:"no_change",summary:$s,cost_usd:$c}'; return
  fi
  git -c user.name="Mormo builder" -c user.email="builder@mormo.invalid" commit -q -m "$title" -m "Requested by the owner through Mormo (job #$id)." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
  git diff --no-renames --text "$base" HEAD > "$out/diff.patch"; chmod 0640 "$out/diff.patch"
  # A plain push of a new branch: no --force, and the ruleset refuses anything outside mormo/*.
  GIT_SSH_COMMAND="$GSSH" git push -q origin "HEAD:refs/heads/$branch" 2>>"$out/git.log" \
    || { write_result --arg id "$id" --arg s "$summary" --argjson c "${cost:-0}" '{id:$id,status:"failed",stage:"aurilis push",summary:$s,cost_usd:$c}'; return; }
  # Open, never merge: the token can't (Contents is read-only) and this script never asks.
  local url
  url=$(GH_TOKEN=$(cat "$AURILIS_KEYS/gh_token") GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 \
    gh pr create --repo pasiphae00/aurilis-core --head "$branch" --title "$title" --body "$summary" 2>>"$out/git.log") \
    || { write_result --arg id "$id" --arg s "$summary" --argjson c "${cost:-0}" '{id:$id,status:"failed",stage:"aurilis pr create",summary:$s,cost_usd:$c}'; return; }
  write_result --arg id "$id" --arg s "$summary" --argjson c "${cost:-0}" --arg url "$url" --arg branch "$branch" \
    '{id:$id,status:"pr_opened",repo:"pasiphae00/aurilis-core",branch:$branch,pr_url:$url,summary:$s,cost_usd:$c,finished_at:(now|floor)}'
}
```

c. In `build()`, right after line 28 (`title=…`), dispatch before touching Mormo's checkout:

```bash
  [ "$kind" = aurilis ] && { build_aurilis "$id" "$req"; return; }
```

`shipper.sh` needs **no change**: it requires `status == "ready"`, so a `pr_opened` result can
never be shipped into Mormo.

## 4. Mormo: `src/selfedit.ts` and `src/tools/selfedit.ts`

`src/selfedit.ts`:
- `BuildResult.status`: add `"pr_opened"`; add optional fields `repo?: string; branch?: string; pr_url?: string;`.
- `queue(…, extra: { kind?: "revert" | "aurilis"; target?: string })`.
- Add a method next to `queueRevert`:

```ts
  /** Queue an owner-approved change to pasiphae00/aurilis-core: the builder opens a PR there (never merges). */
  queueAurilis(title: string, request: string): number {
    return this.queue(title, request, { kind: "aurilis" });
  }
```

`src/tools/selfedit.ts`: a tool alongside `code_change_request`, same input schema and limits,
`ownerOnly: true`, and a `confirm` that shows the whole request, e.g.

```ts
const aurilisChangeRequest = defineTool({
  name: "aurilis_change_request",
  description: "Ask the sandboxed builder to change pasiphae00/aurilis-core (the owner's public repo) and open a pull request there for the owner to review and merge. Never merges, never touches Mormo.",
  // same input as code_change_request
  ownerOnly: true,
  confirm: (i) => `Start an aurilis-core change "${i.title}": a sandboxed builder edits pasiphae00/aurilis-core as briefed below (all of it), pushes branch mormo/job-N and opens a pull request. It can't merge; you review and merge on GitHub. Costs about $1–8.\n\n${i.request}`,
  async run(i, ctx) {
    const id = se(ctx).queueAurilis(i.title, i.request);
    return { id, status: "queued", note: "The builder has started. Mormo messages the owner with the pull request link when it's done." };
  },
});
```

Then make the result reporting (`code_changes` and the build-done message) show `pr_url` for a
`pr_opened` result, and not offer `code_ship` for it. Add tests for `queueAurilis` (queue file
has `kind: "aurilis"`) and for `pr_opened` not being shippable.

Because these touch `src/selfedit.ts` and `src/tools/selfedit.ts`, a self-edit can't make them;
apply them by hand, or allow them for one job.

## 5. Check it works

```bash
sudo -u mormo-builder GIT_SSH_COMMAND="ssh -i /etc/mormo-builder/aurilis/deploy_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/etc/mormo-builder/aurilis/known_hosts" \
  git ls-remote git@github.com:pasiphae00/aurilis-core.git HEAD           # works
# ...same with pasiphae-mormo.git                                         # Permission denied
# push to main from a scratch clone with that key                         # refused by ruleset
sudo -u mormo-builder env GH_TOKEN="$(sudo cat /etc/mormo-builder/aurilis/gh_token)" gh pr merge <n> --repo pasiphae00/aurilis-core   # 403
```
