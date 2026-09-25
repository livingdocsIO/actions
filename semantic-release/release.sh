#!/usr/bin/env bash
# Runs semantic-release from the install in RELEASE_DIR, in the consumer's
# working directory, with the chosen preset, if any, as the shareable config it
# extends in place of the repository config's own `extends`.
set -euo pipefail

[ -n "$NODE_BIN" ] && export PATH="$NODE_BIN:$PATH"
[ -n "$NPMRC" ] && export NPM_CONFIG_GLOBALCONFIG="$NPMRC"

# On main and release-* the runner mints the livingdocs-release App token for a
# job that has contents: write. A tag pushed with it triggers the tag workflows,
# which one pushed with the job token would not.
if [ -z "$GH_TOKEN" ]; then
  GH_TOKEN=$(cat "${GHA_JOB_STATE_DIR:-$HOME/.gha}/app-token" 2>/dev/null || true)
  GH_TOKEN=${GH_TOKEN:-$JOB_TOKEN}
fi
export GH_TOKEN
# semantic-release puts these into the URL of each push only, never into the
# git config, so the checkout keeps no credentials.
export GIT_CREDENTIALS="x-access-token:$GH_TOKEN"
unset JOB_TOKEN

args=()
case "$PRESET" in
  '') ;;
  github | github-verify | npm-github | npm-github-verify) args+=(--extends "$RELEASE_DIR/presets/$PRESET.cjs") ;;
  *) echo "::error::semantic-release: unknown preset '$PRESET'"; exit 1 ;;
esac
case "$DRY_RUN" in
  true) args+=(--dry-run) ;;
  false) ;;
  *) echo "::error::semantic-release: dry-run must be true or false, not '$DRY_RUN'"; exit 1 ;;
esac

exec node "$RELEASE_DIR/node_modules/semantic-release/bin/semantic-release.js" "${args[@]}"
