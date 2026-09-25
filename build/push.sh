#!/usr/bin/env bash
# Pushes the OCI layout in LAYOUT to every tag in TAGS with crane, which only
# mounts layers it read from a registry, never those of a local layout.
set -euo pipefail

CRANE_VERSION=v0.22.1
case "$(uname -m)" in
  x86_64) arch=x86_64 sha=0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0 ;;
  aarch64 | arm64) arch=arm64 sha=898c0cff975f898a33e8c4580bdafb0e7c02c7faa33374e946762f97c4ab7110 ;;
  *) echo "::error::build: no crane build for $(uname -m)"; exit 1 ;;
esac

bin=$(mktemp -d "$RUNNER_TEMP/crane.XXXXXX")
curl -fsSL --retry 3 -o "$bin/crane.tar.gz" \
  "https://github.com/google/go-containerregistry/releases/download/$CRANE_VERSION/go-containerregistry_Linux_$arch.tar.gz"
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
