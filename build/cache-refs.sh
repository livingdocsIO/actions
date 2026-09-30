#!/usr/bin/env bash
# Renders the build's --cache-from and --cache-to lines as $GITHUB_OUTPUT
# heredocs `from` and `to`, one line per registry in BUILD_REGISTRIES.
#
#   cache-refs.sh <image> <mode> <policy>
#
# The layer cache is one registry repository per ref under the project's, the
# image as its tag. Which refs this build may read and which one it may write
# is not decided here: the runner minted the job's registry token with exactly
# those repositories (github-actions-self-hosted, runner/gha-authorize.sh —
# push on the job's own ref, pull on the branches its commit came through and
# on the default branch), so the refs come from the token in the Docker config
# and never name a key the registry would refuse. Without a token there is no
# cache; a runner that could not log in said why in "Set up runner".
set -euo pipefail
image="$1" mode="${2:-max}" policy="${3:-read-write}"
from='' to=''
if [ -n "${BUILD_REGISTRIES:-}" ] && [ "$policy" != off ]; then
  # A registry tag: lowercase, [a-z0-9._-], at most 128 characters.
  tag=$(printf '%s' "$image" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9._-' '-' | sed 's/^[^a-z0-9]*//' | cut -c1-128)
  config="${DOCKER_CONFIG:-$HOME/.docker}/config.json"
  for reg in $BUILD_REGISTRIES; do
    token=$(jq -r --arg reg "$reg" '.auths[$reg].registrytoken // empty' "$config" 2>/dev/null || true)
    if [ -z "$token" ]; then
      echo "::warning::build: no build-cache token for $reg in $config — the runner's \"Set up runner\" step says why; building without the layer cache"
      continue
    fi
    payload=$(cut -d. -f2 <<<"$token" | tr '_-' '/+')
    while [ $(( ${#payload} % 4 )) -ne 0 ]; do payload="$payload="; done
    while read -r name actions; do
      [ -n "$name" ] || continue
      from="${from:+$from$'\n'}type=registry,ref=$reg/$name:$tag,registry.insecure=true"
      if [ "$policy" = read-write ] && [[ " $actions " == *" push "* ]]; then
        to="${to:+$to$'\n'}type=registry,ref=$reg/$name:$tag,mode=$mode,compression=zstd,oci-mediatypes=true,image-manifest=true,ignore-error=true,registry.insecure=true"
      fi
    done < <(printf '%s' "$payload" | base64 -d 2>/dev/null \
      | jq -r '.access[]? | select(.type == "repository" and (.actions | index("pull"))) | .name + " " + (.actions | join(" "))')
  done
fi
printf 'from<<CACHE_EOF\n%s\nCACHE_EOF\n' "$from"
printf 'to<<CACHE_EOF\n%s\nCACHE_EOF\n' "$to"
