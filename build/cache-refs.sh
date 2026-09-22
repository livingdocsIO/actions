#!/usr/bin/env bash
# Renders the cache-from / cache-to lines for docker/build-push-action from the
# runner's registry list. One line per registry each way: the job cannot know
# which host's daemon runs its build, and the daemon is what resolves the
# addresses, so every registry is both a source and a destination.
#
#   cache-refs.sh <scope> <mode> <read-write|read|off>
#
# Prints `from` and `to` as $GITHUB_OUTPUT heredocs; the runner never decodes a
# %0A there. Empty when the host has no registries: the build then runs on the
# daemon's own cache alone.
set -euo pipefail

scope="${1:?scope}" mode="${2:-max}" policy="${3:-read-write}"
registries="${BUILD_REGISTRIES:-}"
namespace="${REGISTRY_NAMESPACE:-buildcache}"
repo=$(printf '%s' "${GITHUB_REPOSITORY:-}" | tr '[:upper:]' '[:lower:]')

from="" to=""
if [ -n "$registries" ] && [ -n "$repo" ] && [ "$policy" != off ]; then
  for reg in $registries; do
    ref="$reg/$namespace/$repo:$scope"
    # registry.insecure: plain HTTP on a private address, without a buildkitd
    # config entry per registry. ignore-error: a registry that is down costs the
    # cache, never the build.
    from="${from:+$from$'\n'}type=registry,ref=$ref,registry.insecure=true"
    [ "$policy" = read-write ] &&
      to="${to:+$to$'\n'}type=registry,ref=$ref,mode=$mode,compression=zstd,oci-mediatypes=true,image-manifest=true,ignore-error=true,registry.insecure=true"
  done
fi
printf 'from<<CACHE_REFS_EOF\n%s\nCACHE_REFS_EOF\nto<<CACHE_REFS_EOF\n%s\nCACHE_REFS_EOF\n' "$from" "$to"
