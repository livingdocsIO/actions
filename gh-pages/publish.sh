#!/usr/bin/env bash
set -euo pipefail

src=$(cd "${DIRECTORY:?}" && pwd)
pages=$(mktemp -d "${RUNNER_TEMP:-/tmp}/gh-pages.XXXXXX")
trap 'rm -rf "$pages"' EXIT

# The token goes to git through the environment, never on a command line.
if [ -n "${TOKEN:-}" ]; then
  echo "::add-mask::$TOKEN"
  export GIT_CONFIG_COUNT=1
  export GIT_CONFIG_KEY_0="http.$REMOTE.extraheader"
  GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$TOKEN" | base64 | tr -d '\n')"
  export GIT_CONFIG_VALUE_0
fi

cd "$pages"
git init -q
git remote add origin "$REMOTE"
if git ls-remote --exit-code --heads origin "$BRANCH" > /dev/null; then
  git fetch -q --depth 1 origin "refs/heads/$BRANCH"
  git checkout -q --detach FETCH_HEAD
else
  code=$?
  [ "$code" = 2 ] || { echo "::error::gh-pages: cannot read $REMOTE"; exit "$code"; }
  echo "gh-pages: $BRANCH does not exist yet, starting it"
  git checkout -q --orphan "$BRANCH"
fi

[ "$CLEAN" = true ] && git rm -rqf --ignore-unmatch .
cp -R "$src/." .
# -f: the published files are often build output the source's .gitignore names.
git add -A -f

if git diff --cached --quiet && git rev-parse -q --verify HEAD > /dev/null; then
  echo "gh-pages: $BRANCH already has these files"
  printf 'pushed=false\ncommit=%s\n' "$(git rev-parse HEAD)" >> "$GITHUB_OUTPUT"
  exit 0
fi

git commit -q --no-verify -m "$MESSAGE"
git push -q origin "HEAD:refs/heads/$BRANCH"
echo "gh-pages: pushed $(git rev-parse --short HEAD) to $BRANCH"
printf 'pushed=true\ncommit=%s\n' "$(git rev-parse HEAD)" >> "$GITHUB_OUTPUT"

[ "$REQUEST_BUILD" = true ] || exit 0
if ! status=$(GH_TOKEN=$TOKEN gh api -X POST "repos/$REPOSITORY/pages/builds" --jq .status 2>&1); then
  echo "::error::gh-pages: pushed, but GitHub refused the Pages build: $status. The token needs pages: write."
  exit 1
fi
echo "gh-pages: requested a Pages build, $status"
