#!/usr/bin/env bash
# Resolves NODE_VERSION against the Node.js release index and puts that build on
# PATH, taking it from the host's node cache when it is there.
#
# The host cache (github-actions-self-hosted host/bin/gha-node-cache.sh) is
# mounted read-only and owned by a uid no container maps, so no job can alter a
# build another job will run. It also carries the release index, refreshed by
# the host every hour, so resolving a version costs no request. Nothing here
# writes to a cache that outlives the job: the runner's tool cache is shared
# with later jobs of the slot and writable by this one, so a build missing from
# the host cache is downloaded, checked against SHASUMS256.txt, and unpacked
# into RUNNER_TEMP.
set -euo pipefail

trusted=${NODE_CACHE_DIR:-/opt/gha/node-cache}
spec=${NODE_VERSION#v}
case "$spec" in
  '' | lts | lts/\*) spec=lts ;;
  latest | current | node) spec=latest ;;
esac

case "${RUNNER_OS:-Linux}/${RUNNER_ARCH:-X64}" in
  Linux/X64) arch=x64 ;;
  Linux/ARM64) arch=arm64 ;;
  *) echo "::error::setup-node: unsupported runner ${RUNNER_OS:-?}/${RUNNER_ARCH:-?}"; exit 1 ;;
esac

if [ "${POINTER_COMPRESSION:-false}" = true ]; then
  if [ "$arch" != x64 ]; then
    echo "::error::setup-node: the pointer-compression build exists for x64 only"
    exit 1
  fi
  base=https://unofficial-builds.nodejs.org/download/release
  flavor=linux-x64-pointer-compression
  variant=x64-pointer-compression
else
  base=https://nodejs.org/dist
  flavor=linux-$arch
  variant=$arch
fi

index="$trusted/index-$variant.json"
if [ ! -s "$index" ]; then
  index="$RUNNER_TEMP/node-index-$variant.json"
  curl -fsS --retry 2 --max-time 30 -o "$index" "$base/index.json" \
    || { echo "::error::setup-node: could not fetch $base/index.json"; exit 1; }
fi

version=$(jq -r --arg flavor "$flavor" --arg spec "$spec" '
  [.[] | select(.files | index($flavor))
    | select(
        if $spec == "lts" then .lts != false
        elif $spec == "latest" then true
        elif ($spec | startswith("lts/")) then (.lts | tostring | ascii_downcase) == ($spec | ltrimstr("lts/") | ascii_downcase)
        else (.version | ltrimstr("v")) as $v | $v == $spec or ($v | startswith($spec + "."))
        end)
    | .version | ltrimstr("v")][0] // empty' "$index")
if [ -z "$version" ]; then
  echo "::error::setup-node: no $flavor build matches '${NODE_VERSION:-lts}'"
  exit 1
fi

dir="$trusted/node/$version/$variant"
if [ -f "$dir.complete" ]; then
  echo "Using node $version from the host cache"
else
  dir="$RUNNER_TEMP/node/$version/$variant"
  file="node-v$version-$flavor.tar.gz"
  tmp=$(mktemp -d "$RUNNER_TEMP/setup-node.XXXXXX")
  curl -fsS --retry 2 --max-time 300 -o "$tmp/$file" "$base/v$version/$file"
  curl -fsS --retry 2 --max-time 30 "$base/v$version/SHASUMS256.txt" | grep "  $file\$" \
    | (cd "$tmp" && sha256sum -c --quiet -) || { echo "::error::setup-node: checksum mismatch for $file"; exit 1; }
  mkdir -p "$dir"
  tar -xzf "$tmp/$file" -C "$dir" --strip-components=1
  rm -rf "$tmp"
  echo "Downloaded node $version, not in the host cache"
fi

echo "$dir/bin" >> "$GITHUB_PATH"
echo "node-version=v$version" >> "$GITHUB_OUTPUT"
echo "node v$version, npm $(PATH="$dir/bin:$PATH" npm --version)"

for pair in NPM_CONFIG_LOGLEVEL=warn NPM_CONFIG_AUDIT=false NPM_CONFIG_FUND=false NPM_CONFIG_UPDATE_NOTIFIER=false; do
  name=${pair%%=*}
  [ -n "${!name:-}" ] || echo "$pair" >> "$GITHUB_ENV"
done
