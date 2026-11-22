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

# actions/checkout's credentials: the extraheader in this clone's config, nowhere else. A
# placeholder through git, the value through a file rewrite: the token never sits in argv,
# where the host's ps would show it.
persist_token() {
  local dest="$1" token="$2" basic config
  git -C "$dest" config "http.$GITHUB_SERVER_URL/.extraheader" "Authorization: Basic GHA_TOKEN_PLACEHOLDER"
  basic=$(printf 'x-access-token:%s' "$token" | base64 | tr -d '\n')
  echo "::add-mask::$token"
  echo "::add-mask::$basic"
  config=$(cat "$dest/.git/config")
  printf '%s\n' "${config//GHA_TOKEN_PLACEHOLDER/$basic}" > "$dest/.git/config"
}

# The workspace the runner's pre-job hook seeded from the host's mirror, which the host
# fetched the job's commit into: the commit actions/checkout would check out for these inputs,
# as `<what> <ref>`, or nothing when only actions/checkout knows (another ref, a shallow or
# partial clone, submodules, LFS, a path, a workspace that is not the seed).
own_seed_target() {
  local ws="$GITHUB_WORKSPACE" sha="${GITHUB_SHA:-}" gref="${GITHUB_REF:-}"
  [ "$repo" = "$own" ] && [ -n "$sha" ] || return 0
  case "$DEST" in ''|.|./|"$ws"|"$ws/") ;; *) return 0 ;; esac
  [ "${FETCH_DEPTH:-0}" = 0 ] && [ "${SUBMODULES:-false}" = false ] && [ "${LFS:-false}" = false ] || return 0
  [ -d "$ws/.git" ] && [ "$(git -C "$ws" config --get remote.origin.url)" = "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY" ] || return 0
  git -C "$ws" cat-file -e "$sha^{commit}" 2>/dev/null || return 0
  if [ "$ref" = "$sha" ]; then
    echo "commit $sha"
    return 0
  fi
  [ -z "$ref" ] || [ "$ref" = "$gref" ] || return 0
  case "$gref" in
    refs/heads/?*) echo "branch ${gref#refs/heads/}" ;;
    refs/pull/?*) echo "pull ${gref#refs/}" ;;
    refs/tags/?*)
      [ "$(git -C "$ws" rev-parse -q --verify "$gref^{commit}")" = "$sha" ] && echo "tag $gref" ;;
  esac
  return 0
}

target=$(own_seed_target)
if [ -n "$target" ]; then
  ws="$GITHUB_WORKSPACE"
  sha="$GITHUB_SHA"
  [ "${CLEAN:-false}" != true ] || git -C "$ws" clean -ffdxq
  # As actions/checkout leaves a reused repository: detached first, no local branches.
  git -C "$ws" update-ref --no-deref HEAD "$sha"
  git -C "$ws" for-each-ref --format='%(refname:short)' refs/heads/ | while IFS= read -r b; do git -C "$ws" branch -q -D "$b"; done
  case "$target" in
    branch\ *)
      branch="${target#branch }"
      git -C "$ws" update-ref "refs/remotes/origin/$branch" "$sha"
      git -C "$ws" checkout -q --force -B "$branch" "refs/remotes/origin/$branch" ;;
    pull\ *)
      git -C "$ws" update-ref "refs/remotes/${target#pull }" "$sha"
      git -C "$ws" checkout -q --force --detach "refs/remotes/${target#pull }" ;;
    *) git -C "$ws" checkout -q --force --detach "$sha" ;;
  esac
  [ "${PERSIST_CREDENTIALS:-false}" != true ] || persist_token "$ws" "$TOKEN"
  echo "Checked out $REPOSITORY at $sha from the workspace the runner seeded, without fetching"
  printf 'ref=%s\nseeded=true\ngranted=false\n' "$ref" >> "$GITHUB_OUTPUT"
  exit 0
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
  # A checkout that pushes: the runner's token for this repository,
  # persisted the way actions/checkout persists credentials — the extraheader
  # in this clone's config, nowhere else in the job. Without one the clone is
  # still here, read-only; whether that fails the step is the workflow's call.
  if [ -n "$PERMISSIONS" ]; then
    # Named as the runner names it: the repository, then a hash of the
    # permissions as canonical JSON. Read once; a second reader fails.
    perms=$(printf '%s' "$PERMISSIONS" | tr ',' '\n' | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//; /^$/d' \
      | jq -Rn '[inputs | capture("^(?<k>[a-z_-]+):[[:space:]]*(?<v>read|write)$") | {key: (.k | gsub("-"; "_")), value: .v}] | from_entries' | jq -cS .)
    token_name="${repo#*/}-$(printf '%s' "$perms" | openssl dgst -sha256 | sed 's/.* //' | cut -c1-8)"
    token_dir="${GHA_JOB_STATE_DIR:-$HOME/.gha}/tokens/github"
    token_file="$token_dir/$token_name"
    token=''
    # gha-token hands the token out once; older runners left it in a file.
    if command -v gha-token >/dev/null 2>&1; then
      if ! token=$(gha-token get "$token_name" 2>"$RUNNER_TEMP/.gha-token.err"); then
        err=$(cat "$RUNNER_TEMP/.gha-token.err"); rm -f "$RUNNER_TEMP/.gha-token.err"
        case "$err" in *"already read"*) echo "$err"; exit 1 ;; esac
        token=''
      fi
      rm -f "$RUNNER_TEMP/.gha-token.err"
    elif [ -e "$token_dir/.consumed-$token_name" ]; then
      echo "::error::checkout: the token for $REPOSITORY ($PERMISSIONS) was already read by an earlier step of this job; a token is read once, by the step that declared it"
      exit 1
    elif [ -s "$token_file" ]; then
      mv "$token_file" "$token_dir/.consumed-$token_name"
      token=$(cat "$token_dir/.consumed-$token_name")
    fi
    if [ -n "$token" ]; then
      persist_token "$dest" "$token"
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
