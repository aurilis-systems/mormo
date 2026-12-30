#!/bin/sh
# Run the behaviour tests on the host (where the API key and Ethereum node are).
#   scripts/eval.sh                       all scenarios
#   scripts/eval.sh timezone --runs 3     one scenario, three times
# Real Claude calls: about $1.20 for the full set.
set -eu
HOST=${MORMO_HOST:?set MORMO_HOST to the ssh host Mormo runs on}
ARGS=""
for a in "$@"; do ARGS="$ARGS '$(printf %s "$a" | sed "s/'/'\\\\''/g")'"; done
ssh "$HOST" "sudo sh -c \"set -a; . /etc/mormo/env; set +a; cd /opt/mormo && MORMO_EVAL_RPC=http://127.0.0.1:8545 MORMO_EVAL_MODEL=${MORMO_EVAL_MODEL:-} MORMO_EVAL_EFFORT=${MORMO_EVAL_EFFORT:-} sudo --preserve-env=ANTHROPIC_API_KEY,MORMO_EVAL_RPC,MORMO_EVAL_MODEL,MORMO_EVAL_EFFORT -u mormo /opt/node/bin/node dist/eval/run.js $ARGS\"" 2>&1 | grep -v '"level":"info"'
