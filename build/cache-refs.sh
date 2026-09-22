#!/usr/bin/env bash
# Renders the cache-from / cache-to lines for docker/build-push-action from the
# runner's registry list. One line per registry each way: the job cannot know
# which host's daemon runs its build, and the daemon is what resolves the
# addresses, so every registry is both a source and a destination.
#
#   cache-refs.sh <scope> <mode> <read-write|read|off>
#
# An empty scope defaults to the image's own name, read from the first of $TAGS.
#
# Two tags per image, because one tag shared by every branch means concurrent
# builds overwrite each other's manifest and each loses the stages the other did
# not export:
#
#   <image>            written by the default branch, read by everything
#   <image>--<branch>  written and read by that branch alone
#
# A branch imports its own tag first and the default branch's second, so it
# starts warm off main rather than cold and never writes where another branch
# reads. The `--` is what gha-prune.sh on the runner hosts matches to expire
# branch tags; renaming it here strands every branch tag there, since the stable
# tag it would then look like is never expired.
#
# Prints `from` and `to` as $GITHUB_OUTPUT heredocs; the runner never decodes a
# %0A there. Empty when the host has no registries: the build then runs on the
# daemon's own cache alone.
set -euo pipefail

scope="${1:-}" mode="${2:-max}" policy="${3:-read-write}"
registries="${BUILD_REGISTRIES:-}"
namespace="${REGISTRY_NAMESPACE:-buildcache}"
repo=$(printf '%s' "${GITHUB_REPOSITORY:-}" | tr '[:upper:]' '[:lower:]')

# Lowercased, and anything outside a tag's charset becomes `-`: branch names
# take characters a reference cannot (`/`, `#`). Two branches can collide into
# one tag that way; they then share a cache, which costs hits and nothing else.
tag_safe() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr -c '[:alnum:]._-' '-'; }

# The repository is already the cache ref's path, so the tag only has to tell
# one image in it from another — which is what the image's own name says. Take
# it from the first build tag, minus registry, namespace and version.
if [ -z "$scope" ]; then
  scope=$(printf '%s\n' "${TAGS:-}" | tr ',' '\n' | tr -d '[:space:]' | grep -m1 . || true)
  scope=${scope##*/}
  scope=${scope%%:*}
  scope=$(tag_safe "$scope")
fi
if [ -z "$scope" ]; then
  echo "::error::build: cache-scope is empty and no image name could be read from tags" >&2
  exit 1
fi

# 128 characters is the tag limit. Truncating the branch rather than the whole
# tag keeps the image name and the `--` marker intact on a long branch name.
branch=""
if [ -n "${REF_NAME:-}" ] && [ "$REF_NAME" != "${DEFAULT_BRANCH:-}" ]; then
  branch="${scope}--$(tag_safe "$REF_NAME")"
  branch=${branch:0:128}
fi

from="" to=""
if [ -n "$registries" ] && [ -n "$repo" ] && [ "$policy" != off ]; then
  for reg in $registries; do
    stable="$reg/$namespace/$repo:$scope"
    write="$stable"
    [ -n "$branch" ] && write="$reg/$namespace/$repo:$branch"
    # registry.insecure: plain HTTP on a private address, without a buildkitd
    # config entry per registry. ignore-error: a registry that is down costs the
    # cache, never the build.
    for ref in ${branch:+"$write"} "$stable"; do
      from="${from:+$from$'\n'}type=registry,ref=$ref,registry.insecure=true"
    done
    [ "$policy" = read-write ] &&
      to="${to:+$to$'\n'}type=registry,ref=$write,mode=$mode,compression=zstd,oci-mediatypes=true,image-manifest=true,ignore-error=true,registry.insecure=true"
  done
fi
printf 'from<<CACHE_REFS_EOF\n%s\nCACHE_REFS_EOF\nto<<CACHE_REFS_EOF\n%s\nCACHE_REFS_EOF\n' "$from" "$to"
