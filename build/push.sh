#!/usr/bin/env bash
# Pushes the OCI layout in LAYOUT to every tag in TAGS with crane, which only
# mounts layers it read from a registry, never those of a local layout.
set -euo pipefail

# crane.json pins the version and the sha256 of each Linux archive; the
# pin-update workflow opens a pull request for each new release.
pins="$(dirname "$0")/crane.json"
[ "$(uname -s)" = Linux ] || { echo "::error::build: crane is pinned for Linux only, not $(uname -s)"; exit 1; }
case "$(uname -m)" in
  x86_64) arch=x86_64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) echo "::error::build: no crane build for $(uname -m)"; exit 1 ;;
esac
version=$(jq -er .version "$pins")
sha=$(jq -er --arg arch "$arch" '.sha256[$arch]' "$pins")

bin=$(mktemp -d "$RUNNER_TEMP/crane.XXXXXX")
curl -fsSL --retry 3 -o "$bin/crane.tar.gz" \
  "https://github.com/google/go-containerregistry/releases/download/$version/go-containerregistry_Linux_$arch.tar.gz"
echo "$sha  $bin/crane.tar.gz" | sha256sum -c --quiet - || { echo "::error::build: crane checksum mismatch"; exit 1; }
tar -xzf "$bin/crane.tar.gz" -C "$bin" crane

# The OCI exporter lists the image once per tag, all under the same digest.
index="$LAYOUT/index.json"
if [ "$(jq '[.manifests[].digest] | unique | length' "$index")" != 1 ]; then
  echo "::error::build: the OCI layout holds more than one image"; exit 1
fi
jq '.manifests |= .[:1]' "$index" > "$index.tmp" && mv "$index.tmp" "$index"

digest=""
for tag in $(printf '%s\n' "$TAGS" | tr ',' '\n' | tr -d ' \t\r' | grep . || true); do
  ref=$("$bin/crane" push "$LAYOUT" "$tag")
  echo "Pushed $ref"
  digest=${digest:-${ref##*@}}
done
echo "digest=$digest" >> "$GITHUB_OUTPUT"
rm -rf "$bin" "$(dirname "$LAYOUT")"
