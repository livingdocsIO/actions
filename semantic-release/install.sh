#!/usr/bin/env bash
# Installs Node.js and semantic-release with its plugins for this step alone.
#
# Node comes from ../setup-node/install.sh at the same ref as this action, but
# its PATH, env and outputs go to scratch files, so the job's own node, npm and
# npmrc stay what the workflow set up. The packages go into a fresh directory
# in RUNNER_TEMP, from the lockfile, with --ignore-scripts: from here on a step
# can mint the npm publish token, so no install script may run, and nothing is
# written to the consumer's node_modules or to a cache a later job runs from.
# On our runners ~/.npm is the host's pre-populated npm cache, which makes this
# an offline install once the lockfile is in it.
set -euo pipefail

scratch=$(mktemp -d "$RUNNER_TEMP/semantic-release.XXXXXX")
mkdir "$scratch/setup-node"
GITHUB_PATH="$scratch/setup-node/path" GITHUB_ENV="$scratch/setup-node/env" \
  GITHUB_OUTPUT="$scratch/setup-node/output" "$GITHUB_ACTION_PATH/../setup-node/install.sh"
node_bin=$(tail -n 1 "$scratch/setup-node/path")
# setup-node writes no env file when the job already has a global npmrc, e.g.
# from its own setup-node step. That one is inherited and stays in effect.
npmrc=
if [ -f "$scratch/setup-node/env" ]; then
  npmrc=$(sed -n 's/^NPM_CONFIG_GLOBALCONFIG=//p' "$scratch/setup-node/env")
fi
export PATH="$node_bin:$PATH"
[ -n "$npmrc" ] && export NPM_CONFIG_GLOBALCONFIG="$npmrc"

dir="$scratch/release"
mkdir "$dir"
cp -R "$GITHUB_ACTION_PATH/package.json" "$GITHUB_ACTION_PATH/package-lock.json" \
  "$GITHUB_ACTION_PATH/presets" "$GITHUB_ACTION_PATH/plugins" "$dir"

start=$SECONDS
# From inside $dir, so the consumer's .npmrc is not read.
cd "$dir"
npm ci --omit=dev --ignore-scripts --prefer-offline --no-audit --no-fund
extra=${EXTRA_PLUGINS:-}
if [ -n "${extra//[[:space:]]/}" ]; then
  # shellcheck disable=SC2086
  npm install --no-save --ignore-scripts --prefer-offline --no-audit --no-fund $extra
fi
echo "Installed semantic-release $(jq -r .version node_modules/semantic-release/package.json) in $((SECONDS - start))s"

{
  echo "dir=$dir"
  echo "node-bin=$node_bin"
  echo "npmrc=$npmrc"
} >> "$GITHUB_OUTPUT"
