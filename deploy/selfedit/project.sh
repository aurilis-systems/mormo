# What differs between the projects this pipeline builds. Sourced by builder.sh, ship-lib.sh and
# verify-app.sh, not run.
#
# With no MORMO_PROJECT it's Mormo itself. Any other project is an app with a definition only root can
# write, /etc/mormo-apps/<name>.json (docs/apps.md). It's outside the app's repository on purpose: nothing
# a build changes can change how it's checked, what it may touch, or how it ships.
#
# The MORMO_* paths are for test/selfedit-scripts.test.ts; the units set only MORMO_PROJECT.
PROJECT=${MORMO_PROJECT:-}
LIB=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
LOCKFILES=(package-lock.json)

if [ -z "$PROJECT" ]; then
  NAME=Mormo SHIPS=mormo BRANCH=main BUDGET=8 VERSIONS=1
  JOBS=${MORMO_JOBS:-/var/lib/mormo-jobs}
  SRC=${MORMO_SRC:-/var/lib/mormo-src}
  WORK=${MORMO_SHIPPER_WORK:-/var/lib/mormo-shipper}
  APP=${MORMO_APP:-/opt/mormo}
  LOCK=${MORMO_LOCK:-/run/mormo-selfedit.lock}
  VERIFY=${MORMO_VERIFY:-/var/lib/mormo-verify}
  DEPLOY_KEY=/etc/mormo-shipper/deploy_key
  BUILDER_UNIT=mormo-builder.service VERIFY_UNIT=mormo-verify
  # Paths a self-edit may never touch: the pipeline itself, deploy units, host scripts, CI.
  FORBIDDEN='^(deploy/|scripts/|\.github/|src/selfedit\.ts$|src/tools/selfedit\.ts$|src/autoship\.ts$)'
  BINARY_OK='^design/.*\.(png|jpe?g|ico|icns)$'
  INSTALL=(npm ci --ignore-scripts --no-audit --no-fund --silent)
  TYPECHECK=(npm run --silent typecheck)
  TESTS=(npm test)
  BUILD=()
else
  # It's part of paths, user names and unit names.
  [[ "$PROJECT" =~ ^[a-z][a-z0-9-]{1,15}$ ]] || { echo "project: \"$PROJECT\" isn't a name this can use (2 to 16 of a-z, 0-9 and -)" >&2; exit 1; }
  DEF=${MORMO_APP_DEFS:-/etc/mormo-apps}/$PROJECT.json
  # One odd field and nothing runs: a typo must not quietly mean "no checks".
  why=$(jq -r '
    def str($k; $max): .[$k] | type == "string" and length > 0 and length <= $max and (test("[\\n\\r]") | not);
    def opt($k; $max): (has($k) | not) or str($k; $max);
    if type != "object" then "it isn'"'"'t an object"
    elif (keys - ["title","about","repo","branch","install","typecheck","test","build","versions","protected","binaries","budget","ship","start","health"]) != [] then "it has fields nobody reads: \(keys - ["title","about","repo","branch","install","typecheck","test","build","versions","protected","binaries","budget","ship","start","health"] | join(", "))"
    elif (str("title"; 40) and (.title | test("^[A-Za-z0-9][A-Za-z0-9 .&-]*$"))) | not then "title is missing or has odd characters"
    elif opt("about"; 600) | not then "about isn'"'"'t a line of text"
    elif (str("repo"; 200) and (.repo | test("^(git@github\\.com:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\\.git|/[A-Za-z0-9_./-]+\\.git)$"))) | not then "repo isn'"'"'t git@github.com:owner/name.git or the path of a bare repository"
    elif (opt("branch"; 60) and ((.branch // "main") | test("^[A-Za-z0-9][A-Za-z0-9_./-]*$"))) | not then "branch isn'"'"'t a branch name"
    elif str("test"; 500) | not then "test is missing: an app with no tests can'"'"'t be built"
    elif (opt("install"; 500) and opt("typecheck"; 500) and opt("build"; 500)) | not then "install, typecheck and build are commands on one line"
    elif (has("versions") and (.versions | type) != "boolean") then "versions is true or false"
    elif ((.protected // []) | type == "array" and all(.[]; type == "string" and test("^[A-Za-z0-9_.@/-]+$"))) | not then "protected is a list of paths"
    elif ((.binaries // []) | type == "array" and all(.[]; type == "string" and test("^[A-Za-z0-9_.@/-]+/$"))) | not then "binaries is a list of folders, each ending in /"
    elif ((.budget // 8) | type == "number" and . >= 1 and . <= 25 and . == floor) | not then "budget is whole dollars, 1 to 25"
    elif (.ship == "push" or .ship == "service") | not then "ship is push or service"
    elif .ship == "service" and (str("start"; 500) | not) then "a service needs start, the command that runs it"
    elif (opt("health"; 200) and ((.health // "/healthz") | test("^/[A-Za-z0-9_./-]*$"))) | not then "health is a path such as /healthz"
    else "" end' "$DEF" 2>/dev/null) || why="it's missing or isn't JSON"
  [ -z "$why" ] || { echo "project: $DEF can't be used: $why" >&2; exit 1; }
  def() { jq -r --arg k "$1" --arg d "${2:-}" 'if .[$k] == null then $d else .[$k] end' "$DEF"; }
  # Paths as one pattern: one ending in / covers what's in it, any other is that file alone.
  paths() { jq -r --argjson more "$2" --arg k "$1" '((.[$k] // []) + $more) | unique | map(gsub("(?<c>[.])"; "\\\(.c)") | if endswith("/") then . else . + "$" end) | if length == 0 then "^$" else "^(" + join("|") + ")" end' "$DEF"; }

  NAME=$(def title) ABOUT=$(def about) SHIPS=$(def ship) BRANCH=$(def branch main) BUDGET=$(def budget 8)
  VERSIONS=; [ "$(def versions true)" = false ] || VERSIONS=1
  JOBS=${MORMO_APPS:-/var/lib/mormo-apps}/$PROJECT
  SRC=$JOBS/src/repo
  WORK=$JOBS/work
  VERIFY=$JOBS/verify
  APP=${MORMO_APP_RELEASES:-/opt/mormo-apps}/$PROJECT/app
  LOCK=${MORMO_LOCK:-/run/mormo-app-$PROJECT.lock}
  DEPLOY_KEY=/etc/mormo-shipper/apps/$PROJECT/deploy_key
  BUILDER_UNIT=mormo-app-builder@$PROJECT.service VERIFY_UNIT=mormo-verify-$PROJECT
  APP_SOCKET=/run/mormo-apps/$PROJECT.sock HEALTH_PATH=$(def health /healthz)
  # Always: what would change how it's built, or make the files that are checked differ from the diff.
  FORBIDDEN=$(paths protected '[".github/", ".claude/", ".mcp.json", ".npmrc", ".gitattributes", ".gitmodules"]')
  BINARY_OK=$(paths binaries '[]')
  LOCKFILES+=(npm-shrinkwrap.json yarn.lock pnpm-lock.yaml requirements.txt pyproject.toml uv.lock poetry.lock)
  INSTALL=(bash -c "$(def install 'if [ -f package-lock.json ]; then npm ci --ignore-scripts --no-audit --no-fund --silent; fi')")
  TYPECHECK=(); [ -z "$(def typecheck)" ] || TYPECHECK=(bash -c "$(def typecheck)")
  TESTS=(bash -c "$(def test)")
  BUILD=(); [ -z "$(def build)" ] || BUILD=(bash -c "$(def build)")
fi

# The version in a commit's (or HEAD's) files, or nothing: package.json's, else a VERSION file's.
version_in() { # git-dir-args… commit
  local c=${*: -1} v
  v=$("${@:1:$#-1}" show "$c:package.json" 2>/dev/null | jq -r '.version // ""' 2>/dev/null)
  [ -n "$v" ] || [ -z "$PROJECT" ] || v=$("${@:1:$#-1}" show "$c:VERSION" 2>/dev/null | head -1)
  echo "$v"
}

# An app's builds have no network but this: the package registries and the model, through the gateway
# (egress.mjs), which holds the API key. Runs in the build's own network, so 127.0.0.1 here is only the build's.
open_gateway() {
  local i packages=${MORMO_RELAY_PACKAGES:-3128} model=${MORMO_RELAY_MODEL:-3129}
  node "$LIB/egress.mjs" relay "$packages" "$model" &
  trap "kill $!" EXIT
  export npm_config_proxy=http://127.0.0.1:$packages npm_config_https_proxy=http://127.0.0.1:$packages PIP_PROXY=http://127.0.0.1:$packages
  export ANTHROPIC_BASE_URL=http://127.0.0.1:$model ANTHROPIC_API_KEY=held-by-the-gateway
  for i in $(seq 100); do (exec 3<>"/dev/tcp/127.0.0.1/$model") 2>/dev/null && return 0; sleep 0.1; done
  echo "the gateway isn't there" >&2; return 1
}
