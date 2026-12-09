#!/usr/bin/env bash
set -euo pipefail

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

list_releases() {
  gh api --paginate --slurp "repos/$GH_REPO/releases?per_page=100" > "$scratch/releases.json" || return 1
  jq -e '
    type == "array" and length > 0 and all(.[]; type == "array") and
    all(.[][]; (.tag_name | type) == "string" and (.draft | type) == "boolean" and (.prerelease | type) == "boolean")
  ' "$scratch/releases.json" >/dev/null
}

if [[ "$1" == --require-new ]]; then
  tag="v$2"
  list_releases
  if ! jq -e --arg tag "$tag" 'all(.[][]; .tag_name != $tag)' "$scratch/releases.json" >/dev/null; then
    echo "GitHub Release $tag already exists. Replay its original Actions distribution or use a higher version." >&2
    exit 1
  fi
  exit 0
fi

tag="v$1"
root=$2
directory="$root/github"
channel="${CHANNEL:-all}"

view() {
  gh release view "$tag" --json databaseId,isDraft,targetCommitish > "$scratch/metadata.json"
}

request() {
  api_exit=0
  gh api --include "repos/$GH_REPO/$1" > "$scratch/response" || api_exit=$?
  api_status=$(awk 'NR == 1 && $1 ~ /^HTTP\// { print $2 }' "$scratch/response")
  awk 'body { print } /^\r?$/ { body=1 }' "$scratch/response" > "$scratch/response.json"
}

if ! view; then
  [[ "$channel" == all || "$channel" == github ]]
  list_releases
  jq -e --arg tag "$tag" 'all(.[][]; .tag_name != $tag)' "$scratch/releases.json" >/dev/null
  gh release create "$tag" --target "$SOURCE_SHA" --draft --notes-file "$root/release-notes.md" --title "Mivark $tag"
  view
fi
metadata="$scratch/metadata.json"
release_id=$(jq -er '.databaseId | select(type == "number" and . > 0)' "$metadata")
draft=$(jq -r '.isDraft | select(type == "boolean")' "$metadata")
[[ "$draft" == true || "$draft" == false ]]
request "commits/$tag"
if [[ "$api_exit" == 0 && "$api_status" == 200 ]]; then
  test "$(jq -er .sha "$scratch/response.json")" = "$SOURCE_SHA"
else
  test "$draft" = true
  [[ "$api_exit" != 0 && "$api_status" == 422 ]]
  jq -e --arg tag "$tag" '.message == ("No commit found for SHA: " + $tag)' "$scratch/response.json" >/dev/null
  test "$(jq -r .targetCommitish "$metadata")" = "$SOURCE_SHA"
fi

if [[ "$draft" == true ]]; then
  [[ "$channel" == all || "$channel" == github ]]
  gh release edit "$tag" --notes-file "$root/release-notes.md"
fi

verify() {
  gh api "repos/$GH_REPO/releases/$release_id" > "$scratch/assets.json"
  jq -e --argjson id "$release_id" --arg tag "$tag" '
    .id == $id and .tag_name == $tag and .prerelease == false and (.assets | type) == "array"
  ' "$scratch/assets.json" >/dev/null
  local complete=$1
  jq -r '.assets[].name' "$scratch/assets.json" | sort > "$scratch/received"
  (cd "$directory" && ls -1) | sort > "$scratch/expected"
  if [[ -n "$(comm -13 "$scratch/expected" "$scratch/received")" ]]; then
    echo "Unexpected GitHub release assets." >&2
    return 1
  fi
  if [[ "$complete" == true && -n "$(comm -23 "$scratch/expected" "$scratch/received")" ]]; then
    echo "GitHub release is missing frozen assets." >&2
    return 1
  fi
  local asset name hash digest
  for asset in "$directory"/*; do
    name=$(basename "$asset")
    digest=$(jq -r --arg file "$name" '.assets[] | select(.name == $file) | .digest // "unavailable"' "$scratch/assets.json")
    if [[ -z "$digest" ]]; then
      gh release upload "$tag" "$asset"
    elif [[ "$digest" == unavailable ]]; then
      mkdir -p "$scratch/download"
      gh release download "$tag" --pattern "$name" --dir "$scratch/download" --clobber
      cmp "$asset" "$scratch/download/$name"
    else
      hash=$(sha256sum "$asset" | cut -d ' ' -f 1)
      if [[ "$digest" != "sha256:$hash" ]]; then
        echo "GitHub release asset $name differs from the frozen distribution." >&2
        return 1
      fi
    fi
  done
  test "$(jq -r .body "$scratch/assets.json")" = "$(cat "$root/release-notes.md")"
}

latest() {
  local api_exit api_status
  request releases/latest
  if [[ "$api_exit" == 0 && "$api_status" == 200 ]]; then
    jq -er '
      select(.draft == false and .prerelease == false) | .tag_name |
      select(test("^v(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)$"))
    ' "$scratch/response.json"
  elif [[ "$api_exit" != 0 && "$api_status" == 404 ]]; then
    jq -e '.message == "Not Found"' "$scratch/response.json" >/dev/null || return 1
    # GitHub also returns 404 for inaccessible repositories. Confirm access
    # and the absence of any stable public release before treating it as first.
    list_releases || return 1
    jq -e 'all(.[][]; .draft or .prerelease)' "$scratch/releases.json" >/dev/null
  else
    echo "Could not determine GitHub latest release (HTTP ${api_status:-unavailable})." >&2
    return 1
  fi
}

published=false
if [[ "$draft" == true ]]; then
  verify false
  verify true
  live=$(latest)
  if [[ -n "$live" && "$(printf '%s\n' "$live" "$tag" | sort -V | tail -1)" != "$tag" ]]; then
    echo "Refusing to replace newer GitHub latest release $live." >&2
    exit 1
  fi
  gh release edit "$tag" --draft=false --latest
  published=true
fi
verify true
jq -e '.draft == false' "$scratch/assets.json" >/dev/null
test "$(gh api "repos/$GH_REPO/commits/$tag" --jq .sha)" = "$SOURCE_SHA"
if [[ "$published" == true ]]; then
  live=$(latest)
  test "$live" = "$tag"
fi
