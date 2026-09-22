#!/usr/bin/env bash
# Prints the image's org.opencontainers.image.* labels, one `key=value` per
# line. The caller appends the workflow's own `labels` lines after these, and
# buildx lets the last line for a key win, so everything here is a default.
#
# Three sources, each more specific than the last:
#
#   - the job: source, revision, vendor and the commit's date. GITHUB_SERVER_URL
#     plus GITHUB_REPOSITORY rather than the github.repositoryUrl context, which
#     is the git:// form and not a URL anything follows.
#   - the repository as the event payload describes it: name, description,
#     license and home page. Present on push, pull_request and
#     workflow_dispatch, absent on schedule, hence the guard.
#   - the package.json of the build context, then of the workspace, for the
#     fields the repository leaves empty. The title is not one of them: it is
#     the repository's name, always, because a title is a name — the package's
#     name is an identifier and its description belongs in the description.
#
# Deliberately not derived: org.opencontainers.image.version. A package.json
# version in these repos is whatever was committed, e.g. 0.0.0-placeholder in
# livingdocs-server, because semantic-release never commits the bump — it would
# be wrong on every image. The version a release has lives in the image tag.
#
# Requires jq.
set -euo pipefail

value () { jq -r "$1 // empty" "$2" 2>/dev/null || true; }

# npm allows "MIT" or the older {"type": "MIT"}.
license_of () {
  jq -r '(.license | if type == "object" then .type else . end) // empty' "$1" 2>/dev/null || true
}

# A description is free text and may wrap; a label may not.
oneline () { tr '\n\r' '  ' | sed 's/  */ /g; s/^ //; s/ *$//'; }

emit () { if [ -n "$2" ]; then echo "org.opencontainers.image.$1=$2"; fi; }

# The repository's name, always: a title is a name, and the package's name is
# an identifier (@livingdocs/server) while its description is a sentence, which
# is what the description label is for.
title=${GITHUB_REPOSITORY##*/}
description=
licenses=
url=
home=

event="${GITHUB_EVENT_PATH:-}"
if [ -n "$event" ] && [ -r "$event" ]; then
  got=$(value .repository.name "$event"); if [ -n "$got" ]; then title=$got; fi
  description=$(value .repository.description "$event")
  licenses=$(value .repository.license.spdx_id "$event")
  home=$(value .repository.homepage "$event")
  url=$(value .repository.html_url "$event")
fi

# GitHub reports an unlicensed repository as NOASSERTION.
case "$licenses" in NOASSERTION | NONE) licenses= ;; esac

for package in "${CONTEXT:-.}/package.json" "${GITHUB_WORKSPACE:-.}/package.json"; do
  [ -r "$package" ] || continue
  if [ -z "$description" ]; then description=$(value .description "$package"); fi
  # GitHub's SPDX id first: the label is defined as an SPDX expression, and a
  # package's string need not be one ("SEE LICENSE IN copyright").
  if [ -z "$licenses" ]; then licenses=$(license_of "$package"); fi
  if [ -z "$home" ]; then home=$(value .homepage "$package"); fi
  break
done

# The home page where the repository has one, its page otherwise.
if [ -n "$home" ]; then url=$home; fi
if [ -n "$description" ]; then description=$(printf '%s' "$description" | oneline); fi

emit source "${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-}"
emit revision "${GITHUB_SHA:-}"
emit vendor "${GITHUB_REPOSITORY_OWNER:-}"
emit created "${CREATED:-}"
emit title "$title"
emit description "$description"
emit licenses "$licenses"
emit url "$url"
