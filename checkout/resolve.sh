#!/usr/bin/env bash
# Picks the ref for livingdocsIO/actions/checkout from `ref` or
# `ref-preference`, and puts the runner's clone of another repository in place
# of a fetch. Prints `ref`, `seeded` and `granted` to $GITHUB_OUTPUT.
set -euo pipefail
lc() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

repo=$(lc "$REPOSITORY")
own=$(lc "$GITHUB_REPOSITORY")
seed="${GHA_JOB_STATE_DIR:-$HOME/.gha}/repos/${repo#*/}"
seeded=false
granted=false
PERMISSIONS="${PERMISSIONS:-}"
REQUIRED="${REQUIRED:-true}"

ref="$REF"
candidates=$(printf '%s\n' "$REF_PREFERENCE" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//; /^$/d' | awk '!seen[$0]++')

if [ "$repo" != "$own" ] && [ "${repo%%/*}" = "${own%%/*}" ] && [ "$OWN_TOKEN" = true ]; then
  if [ -d "$seed/.git" ]; then
    seeded=true
  else
    echo "::notice::checkout: the runner cloned no $REPOSITORY for this job; its \"Set up runner\" log says why"
  fi
fi


branches() {
  if $seeded; then
    git -C "$seed" for-each-ref --format='%(refname:lstrip=3)' refs/remotes/origin/ | { grep -vxF HEAD || true; }
  else
    # The token through the environment, never argv.
    GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 \
      GIT_CONFIG_KEY_0="http.$GITHUB_SERVER_URL/.extraheader" \
      GIT_CONFIG_VALUE_0="Authorization: Basic $(printf 'x-access-token:%s' "$TOKEN" | base64 | tr -d '\n')" \
      git ls-remote --heads "$GITHUB_SERVER_URL/$REPOSITORY" | sed 's#.*refs/heads/##'
  fi
}

if [ -z "$ref" ] && [ -n "$candidates" ]; then
  heads=$(branches)
  while IFS= read -r candidate; do
    grep -qxF "$candidate" <<<"$heads" && { ref=$candidate; break; }
  done <<<"$candidates"
  if [ -z "$ref" ]; then
    echo "::error::checkout: none of $(paste -sd' ' - <<<"$candidates") is a branch of $REPOSITORY"
    exit 1
  fi
fi

if $seeded; then
  if [ -z "$DEST" ]; then
    echo "::error::checkout: give $REPOSITORY a path; the workspace root holds $GITHUB_REPOSITORY"
    exit 1
  fi
  case "$DEST" in
    /*) dest="$DEST" ;;
    *) dest="$GITHUB_WORKSPACE/$DEST" ;;
  esac
  rm -rf "$dest"
  mkdir -p "$(dirname "$dest")"
  mv "$seed" "$dest"
  # A checkout that pushes: the token the runner parked for this repository,
  # persisted the way actions/checkout persists credentials — the extraheader
  # in this clone's config, nowhere else in the job. Without one the clone is
  # still here, read-only; whether that fails the step is the workflow's call.
  if [ -n "$PERMISSIONS" ]; then
    token_file="${GHA_JOB_STATE_DIR:-$HOME/.gha}/tokens/github/${repo#*/}"
    if [ -s "$token_file" ]; then
      # A placeholder through git, the value through a file rewrite: the token
      # never sits in argv, where the host's ps would show it.
      git -C "$dest" config "http.$GITHUB_SERVER_URL/.extraheader" "Authorization: Basic GHA_TOKEN_PLACEHOLDER"
      basic=$(printf 'x-access-token:%s' "$(cat "$token_file")" | base64 | tr -d '\n')
      config=$(cat "$dest/.git/config")
      printf '%s\n' "${config//GHA_TOKEN_PLACEHOLDER/$basic}" > "$dest/.git/config"
      granted=true
    elif [ "$REQUIRED" = false ]; then
      echo "::notice::checkout: the runner minted no token for $REPOSITORY ($PERMISSIONS); its \"Set up runner\" log says why. The clone is read-only, granted=false"
    else
      echo "::error::checkout: the runner minted no token for $REPOSITORY ($PERMISSIONS); its \"Set up runner\" log says why"
      exit 1
    fi
  fi
  if [ -z "$ref" ]; then
    ref=$(git -C "$dest" symbolic-ref --quiet --short refs/remotes/origin/HEAD || echo origin/main)
    ref=${ref#origin/}
  fi
  if git -C "$dest" show-ref --verify --quiet "refs/remotes/origin/$ref"; then
    git -C "$dest" checkout -q -B "$ref" --track "origin/$ref"
  else
    git -C "$dest" checkout -q --detach "$ref"
  fi
  echo "Checked out $REPOSITORY at $ref ($(git -C "$dest" rev-parse --short HEAD)) from the runner's clone"
fi

printf 'ref=%s\nseeded=%s\ngranted=%s\n' "$ref" "$seeded" "$granted" >> "$GITHUB_OUTPUT"
