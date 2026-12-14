#!/usr/bin/env bash
# pin-update.sh relcut|crane: checks the tool's newest release against its pin
# (relcut/releases.json, build/crane.json), verifies the assets and rewrites the
# pin. VERSION checks that release instead, even when it is pinned. ASSETS is
# the download directory: assets already in it are not downloaded again.
# Writes the pull request body to $ASSETS/body.md and, when the pin changed,
# changed=true and version= to GITHUB_OUTPUT.
set -euo pipefail

tool=${1:?relcut or crane}
root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
ASSETS=${ASSETS:-$(mktemp -d)}
mkdir -p "$ASSETS"
out=${GITHUB_OUTPUT:-/dev/null}

case "$tool" in
  relcut)
    repo=marcbachmann/relcut pins=relcut/releases.json sums=SHA256SUMS
    names=(relcut-aarch64-apple-darwin relcut-aarch64-unknown-linux-musl relcut-x86_64-apple-darwin relcut-x86_64-unknown-linux-musl)
    extra=()
    ;;
  crane)
    repo=google/go-containerregistry pins=build/crane.json sums=checksums.txt
    names=(go-containerregistry_Linux_x86_64.tar.gz go-containerregistry_Linux_arm64.tar.gz)
    extra=(multiple.intoto.jsonl)
    ;;
  *) echo "::error::pin-update: no tool $tool"; exit 1 ;;
esac

tag=${VERSION:-$(gh release view -R "$repo" --json tagName -q .tagName)}
release=$(gh api "repos/$repo/releases/tags/$tag")
case "$tool" in
  relcut) pinned=$(jq -r --arg v "${tag#v}" 'has($v)' "$root/$pins") ;;
  crane) pinned=$(jq -r --arg v "$tag" '.version == $v' "$root/$pins") ;;
esac
if [ "$pinned" = true ] && [ -z "${VERSION:-}" ]; then
  echo "$tool $tag is pinned already"
  exit 0
fi

log="$ASSETS/verify.log"
: > "$log"
note () { echo "$*" | tee -a "$log"; }
die () { echo "::error::pin-update: $tool $tag: $*"; exit 1; }

[ "$(jq -r .immutable <<< "$release")" = true ] && note "release $tag is immutable" \
  || note "release $tag is NOT immutable: its assets could be replaced after this check"
[ "$(jq -r .prerelease <<< "$release")" = false ] || die "is a prerelease"

for name in "$sums" "${names[@]}" "${extra[@]}"; do
  [ -s "$ASSETS/$name" ] || gh release download "$tag" -R "$repo" -p "$name" -D "$ASSETS" --clobber
done

declare -A sha
for name in "${names[@]}"; do
  sha[$name]=$(sha256sum "$ASSETS/$name" | cut -d' ' -f1)
  listed=$(awk -v n="$name" '{f=$2; sub(/^\*/, "", f)} f == n {print $1}' "$ASSETS/$sums")
  served=$(jq -r --arg n "$name" '.assets[] | select(.name == $n) | .digest' <<< "$release")
  [ "$listed" = "${sha[$name]}" ] || die "$name hashes to ${sha[$name]}, its $sums says '${listed}'"
  [ "$served" = "sha256:${sha[$name]}" ] || die "$name hashes to ${sha[$name]}, the release API says '${served}'"
  note "$name ${sha[$name]}: matches $sums and the release API's asset digest"
done

attested=0 unattested=0
for name in "${names[@]}"; do
  case "$tool" in
    crane)
      # SLSA provenance from slsa-github-generator, signed through Sigstore for
      # the release workflow of $repo at the tag.
      gh attestation verify "$ASSETS/$name" --bundle "$ASSETS/multiple.intoto.jsonl" -R "$repo" \
        --signer-workflow slsa-framework/slsa-github-generator/.github/workflows/generator_generic_slsa3.yml \
        --source-ref "refs/tags/$tag" --predicate-type https://slsa.dev/provenance/v0.2 \
        > "$ASSETS/attest.out" 2>&1 || { cat "$ASSETS/attest.out"; die "$name fails its SLSA provenance"; }
      attested=$((attested + 1))
      note "$name: SLSA provenance verified, built by $repo's release workflow at refs/tags/$tag"
      ;;
    relcut)
      if gh attestation verify "$ASSETS/$name" -R "$repo" > "$ASSETS/attest.out" 2>&1; then
        attested=$((attested + 1))
        note "$name: GitHub artifact attestation verified for $repo"
      elif grep -q 'HTTP 404' "$ASSETS/attest.out"; then
        unattested=$((unattested + 1))
      else
        cat "$ASSETS/attest.out"; die "$name fails its attestation"
      fi
      ;;
  esac
done
[ "$attested" = 0 ] || [ "$unattested" = 0 ] || die "$unattested of ${#names[@]} assets have no attestation, the others do"
if [ "$unattested" != 0 ]; then
  note "no GitHub artifact attestations on $repo's assets: their authenticity rests on the release being"
  note "immutable and made by $(jq -r .author.login <<< "$release"); actions/attest-build-provenance in"
  note "$repo's release workflow would let this check verify where they were built"
fi

tmp=$(mktemp)
before=$(mktemp)
cp "$root/$pins" "$before"
case "$tool" in
  relcut)
    builds=$(for n in "${names[@]}"; do jq -n --arg k "${n#relcut-}" --arg v "${sha[$n]}" '{($k): $v}'; done | jq -s add)
    jq --arg v "${tag#v}" --argjson s "$builds" \
      '. + {($v): $s} | to_entries | sort_by(.key | split(".") | map(tonumber)) | from_entries' "$root/$pins" > "$tmp"
    ;;
  crane)
    jq -n --arg v "$tag" --arg x "${sha[go-containerregistry_Linux_x86_64.tar.gz]}" --arg a "${sha[go-containerregistry_Linux_arm64.tar.gz]}" \
      '{version: $v, sha256: {x86_64: $x, arm64: $a}}' > "$tmp"
    ;;
esac
mv "$tmp" "$root/$pins"

{
  echo "Pins $tool $tag in \`$pins\`: https://github.com/$repo/releases/tag/$tag"
  echo
  echo "Checked on a GitHub-hosted runner by the pin-update workflow:"
  echo
  echo '```'
  cat "$log"
  echo '```'
  echo
  echo "A CODEOWNER review is the trust step; this workflow never merges."
} > "$ASSETS/body.md"

if diff -u --label "a/$pins" --label "b/$pins" "$before" "$root/$pins"; then
  echo "$tool $tag: the pin is unchanged"
else
  { echo "changed=true"; echo "version=$tag"; } >> "$out"
fi
