#!/usr/bin/env bash
# Resolves NODE_VERSION against the Node.js release index and puts that build on
# PATH, taking it from the host's node cache when it is there.
#
# The host cache (github-actions-self-hosted host/bin/gha-node-cache.sh) is
# mounted read-only and owned by a uid no container maps, so no job can alter a
# build another job will run. It also carries the release indexes, refreshed by
# the host every hour, so resolving a version costs no request. Nothing here
# writes to a cache that outlives the job: a build missing from the host cache
# is downloaded, checked against SHASUMS256.txt, and unpacked into RUNNER_TEMP.
#
# `lts` is the newest LTS line, `lts-1` the one before it, and so on. A `-pc`
# suffix, as in `24-pc` or `lts-1-pc`, resolves against the pointer-compression
# builds alone. Without NODE_VERSION the newest LTS is taken, as its
# pointer-compression build on x64 when unofficial-builds has that exact
# version. Any other version gets the regular build. Case does not matter.
set -euo pipefail

# The version NODE_VERSION_FILE names: in package.json the node entry of
# devEngines.runtime, volta.node or engines.node, in .tool-versions the nodejs
# line, in any other file, e.g. .nvmrc or .node-version, the first line that is
# not a comment.
version_from_file() {
  local file=$1 found
  case "$(basename "$file")" in
    *.json)
      found=$(jq -r '
        (.devEngines.runtime // empty | if type == "array" then .[] else . end
          | select(.name == "node") | .version)
        // .volta.node // .engines.node // empty' "$file") ;;
    .tool-versions)
      found=$(awk '$1 == "nodejs" || $1 == "node" { print $2; exit }' "$file") ;;
    *)
      found=$(sed -e 's/#.*//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' "$file" | awk 'NF { print; exit }') ;;
  esac
  found=${found%.x}
  found=${found%.\*}
  case "$found" in
    ^*) found=${found#^}; found=${found%%.*} ;;
    \~*) found=${found#\~};[[ "$found" =~ ^v?[0-9]+(\.[0-9]+)? ]] && found=${BASH_REMATCH[0]} ;;
    =*) found=${found#=} ;;
  esac
  if [ -z "$found" ] || [[ "$found" =~ [[:space:]\<\>\|] ]]; then
    echo "::error::setup-node: $file names no single version ('$found'), write e.g. 24 or ^24.1" >&2
    return 1
  fi
  echo "$found"
}

if [ -z "${NODE_VERSION:-}" ] && [ -n "${NODE_VERSION_FILE:-}" ]; then
  file=$NODE_VERSION_FILE
  [ "${file#/}" = "$file" ] && file="${GITHUB_WORKSPACE:-.}/$file"
  [ -f "$file" ] || { echo "::error::setup-node: node-version-file $NODE_VERSION_FILE does not exist"; exit 1; }
  NODE_VERSION=$(version_from_file "$file")
  echo "node-version '$NODE_VERSION' from $NODE_VERSION_FILE"
elif [ -n "${NODE_VERSION:-}" ] && [ -n "${NODE_VERSION_FILE:-}" ]; then
  echo "::warning::setup-node: node-version and node-version-file are both set, node-version wins"
fi

trusted=${NODE_CACHE_DIR:-/opt/gha/node-cache}
spec=$(tr '[:upper:]' '[:lower:]' <<<"${NODE_VERSION:-}")
spec=${spec#v}
pointer_compression=false
[ -z "$spec" ] && pointer_compression=auto
case "$spec" in *-pc) spec=${spec%-pc}; pointer_compression=true ;; esac
case "$spec" in
  '' | lts | lts/\*) spec=lts-0 ;;
  latest | current | node) spec=latest ;;
esac

case "${RUNNER_OS:-Linux}/${RUNNER_ARCH:-X64}" in
  Linux/X64) arch=x64 ;;
  Linux/ARM64) arch=arm64 ;;
  *) echo "::error::setup-node: unsupported runner ${RUNNER_OS:-?}/${RUNNER_ARCH:-?}"; exit 1 ;;
esac

if [ "$arch" != x64 ]; then
  if [ "$pointer_compression" = true ]; then
    echo "::error::setup-node: the pointer-compression build exists for x64 only"
    exit 1
  fi
  pointer_compression=false
fi

OFFICIAL=https://nodejs.org/dist
UNOFFICIAL=https://unofficial-builds.nodejs.org/download/release
PC_VARIANT=x64-pointer-compression

base_of() { [ "$1" = "$PC_VARIANT" ] && echo "$UNOFFICIAL" || echo "$OFFICIAL"; }

# Prints the path of the variant's release index, fetching it unless the host
# cache has one.
index_of() {
  local cached="$trusted/index-$1.json" fetched="$RUNNER_TEMP/node-index-$1.json"
  if [ -s "$cached" ]; then
    echo "$cached"
  elif [ -s "$fetched" ] || curl -fsS --retry 2 --max-time 30 -o "$fetched" "$(base_of "$1")/index.json"; then
    echo "$fetched"
  else
    return 1
  fi
}

# `lts-N` is the major of the N-th newest LTS line in the official index, so
# `lts-1` and `lts-1-pc` name the same line whatever the pointer-compression
# builds cover.
if [[ "$spec" =~ ^lts-([0-9]+)$ ]]; then
  n=${BASH_REMATCH[1]}
  official=$(index_of "$arch") || { echo "::error::setup-node: could not fetch $OFFICIAL/index.json"; exit 1; }
  spec=$(jq -r --argjson n "$n" \
    '[.[] | select(.lts != false) | .version | ltrimstr("v") | split(".")[0] | tonumber] | unique | reverse | .[$n] // empty' "$official")
  if [ -z "$spec" ]; then
    echo "::error::setup-node: there is no LTS line '${NODE_VERSION}'"
    exit 1
  fi
fi

# The newest version in the index matching $spec that has a build of $2.
resolve() {
  jq -r --arg flavor "linux-$2" --arg spec "$spec" '
    [.[] | select(.files | index($flavor))
      | select(
          if $spec == "latest" then true
          elif ($spec | startswith("lts/")) then (.lts | tostring | ascii_downcase) == ($spec | ltrimstr("lts/") | ascii_downcase)
          else (.version | ltrimstr("v")) as $v | $v == $spec or ($v | startswith($spec + "."))
          end)
      | .version | ltrimstr("v")][0] // empty' "$1"
}

has_build() {
  jq -e --arg flavor "linux-$2" --arg v "v$3" 'any(.[]; .version == $v and (.files | index($flavor)))' "$1" >/dev/null
}

released() {
  jq -r --arg v "v$2" '[.[] | select(.version == $v) | .date | strptime("%Y-%m-%d") | mktime][0] // empty' "$1"
}

if [ "$pointer_compression" = true ]; then
  variant=$PC_VARIANT
  index=$(index_of "$variant") || { echo "::error::setup-node: could not fetch $UNOFFICIAL/index.json"; exit 1; }
  version=$(resolve "$index" "$variant")

  # unofficial-builds stopped building some lines, e.g. 22 at 22.1.0; a build
  # lagging its line by a few days is a release that is still on its way.
  official=$(index_of "$arch") || { echo "::error::setup-node: could not fetch $OFFICIAL/index.json"; exit 1; }
  newest=$(resolve "$official" "$arch")
  if [ -n "$version" ] && [ -n "$newest" ] && [ "$version" != "$newest" ]; then
    lag=$(( ($(released "$official" "$newest") - $(released "$index" "$version")) / 86400 ))
    if [ "$lag" -gt 30 ]; then
      echo "::error::setup-node: the newest pointer-compression build for '${NODE_VERSION}' is $version, $lag days behind $newest; drop the -pc suffix"
      exit 1
    fi
  fi
else
  variant=$arch
  index=$(index_of "$variant") || { echo "::error::setup-node: could not fetch $OFFICIAL/index.json"; exit 1; }
  version=$(resolve "$index" "$variant")
  if [ -n "$version" ] && [ "$pointer_compression" = auto ] \
    && pc_index=$(index_of "$PC_VARIANT") && has_build "$pc_index" "$PC_VARIANT" "$version"; then
    variant=$PC_VARIANT
  fi
fi
if [ -z "$version" ]; then
  echo "::error::setup-node: no linux-$variant build matches '${NODE_VERSION:-lts}'"
  exit 1
fi

base=$(base_of "$variant")
dir="$trusted/node/$version/$variant"
if [ -f "$dir.complete" ]; then
  echo "Using node $version ($variant) from the host cache"
else
  dir="$RUNNER_TEMP/node/$version/$variant"
  file="node-v$version-linux-$variant.tar.gz"
  tmp=$(mktemp -d "$RUNNER_TEMP/setup-node.XXXXXX")
  curl -fsS --retry 2 --max-time 300 -o "$tmp/$file" "$base/v$version/$file"
  curl -fsS --retry 2 --max-time 30 "$base/v$version/SHASUMS256.txt" | grep "  $file\$" \
    | (cd "$tmp" && sha256sum -c --quiet -) || { echo "::error::setup-node: checksum mismatch for $file"; exit 1; }
  mkdir -p "$dir"
  tar -xzf "$tmp/$file" -C "$dir" --strip-components=1
  rm -rf "$tmp"
  echo "Downloaded node $version ($variant), not in the host cache"
fi

echo "$dir/bin" >> "$GITHUB_PATH"
echo "node-version=v$version" >> "$GITHUB_OUTPUT"
echo "pointer-compression=$([ "$variant" = "$PC_VARIANT" ] && echo true || echo false)" >> "$GITHUB_OUTPUT"
echo "node v$version, npm $(PATH="$dir/bin:$PATH" npm --version)"

# A global npmrc rather than NPM_CONFIG_* variables, which would outrank the
# repository's own .npmrc. From here, a project or user .npmrc, a variable or a
# flag each still override these.
if [ -z "${NPM_CONFIG_GLOBALCONFIG:-}${npm_config_globalconfig:-}" ]; then
  npmrc="$RUNNER_TEMP/setup-node.npmrc"
  printf '%s\n' loglevel=warn audit=false fund=false update-notifier=false > "$npmrc"
  echo "NPM_CONFIG_GLOBALCONFIG=$npmrc" >> "$GITHUB_ENV"
fi
