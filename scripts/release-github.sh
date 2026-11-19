#!/usr/bin/env bash
set -euo pipefail

tag="v$1"
directory=$2
# A draft points at the source commit before GitHub creates the tag.
if ! gh release view "$tag" --json isDraft,targetCommitish,assets > "$RUNNER_TEMP/mivark-release.json"; then
  gh release create "$tag" --target "$GITHUB_SHA" --draft --generate-notes
  gh release view "$tag" --json isDraft,targetCommitish,assets > "$RUNNER_TEMP/mivark-release.json"
fi

metadata="$RUNNER_TEMP/mivark-release.json"
if tagged_sha=$(gh api "repos/$GH_REPO/commits/$tag" --jq .sha 2>/dev/null); then
  test "$tagged_sha" = "$GITHUB_SHA"
else
  test "$(jq -r .isDraft "$metadata")" = true
  test "$(jq -r .targetCommitish "$metadata")" = "$GITHUB_SHA"
fi

download=$(mktemp -d)
trap 'rm -rf "$download"' EXIT
if jq -e '.assets | length > 0' "$metadata" >/dev/null; then
  gh release download "$tag" --pattern '*' --dir "$download"
fi

for asset in "$directory"/*; do
  name=$(basename "$asset")
  if [ -f "$download/$name" ]; then
    if ! cmp -s "$asset" "$download/$name"; then
      echo "Release asset $name already exists with different contents." >&2
      exit 1
    fi
  elif [ "$(jq -r .isDraft "$metadata")" = true ]; then
    gh release upload "$tag" "$asset"
  else
    echo "Published release does not contain $name." >&2
    exit 1
  fi
done
