#!/usr/bin/env bash
set -euo pipefail

archive() {
  GH_TOKEN="$ARCHIVE_TOKEN" gh "$@" --repo "$ARCHIVE_REPO"
}

check_archive() {
  : "${ARCHIVE_REPO:?Set RELEASE_ARCHIVE_REPOSITORY}"
  : "${ARCHIVE_TOKEN:?Set RELEASE_ARCHIVE_TOKEN}"
  [[ "$ARCHIVE_REPO" != "$GH_REPO" ]]
  [[ "$(GH_TOKEN="$ARCHIVE_TOKEN" gh api "repos/$ARCHIVE_REPO" --jq .private)" == true ]]
}

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export SOURCE_SHA="$GITHUB_SHA" SOURCE_RUN_ID="$GITHUB_RUN_ID"
if [[ -n "${REPLAY_RUN_ID:-}" ]]; then
  [[ "$REPLAY_RUN_ID" =~ ^[1-9][0-9]*$ ]]
  run=$(gh api "repos/$GH_REPO/actions/runs/$REPLAY_RUN_ID")
  workflow=$(gh api "repos/$GH_REPO/actions/workflows/release.yml" --jq .id)
  jq -e --arg repo "$GH_REPO" --argjson workflow "$workflow" '
    .workflow_id == $workflow and .head_repository.full_name == $repo and
    .head_branch == "main" and .status == "completed" and
    (.event == "push" or .event == "workflow_dispatch")
  ' <<< "$run" >/dev/null
  SOURCE_SHA=$(jq -er .head_sha <<< "$run")
  SOURCE_RUN_ID="$REPLAY_RUN_ID"
  git merge-base --is-ancestor "$SOURCE_SHA" origin/main
  VERSION=$(git show "$SOURCE_SHA:package.json" | jq -er .version)
  export VERSION
  name="distribution-v$VERSION-$SOURCE_SHA"
  gh api --paginate "repos/$GH_REPO/actions/runs/$SOURCE_RUN_ID/jobs?filter=all&per_page=100" \
    --jq '.jobs[] | select(.name == "assemble" and .conclusion == "success") | .id' > "$scratch/jobs"
  test -s "$scratch/jobs"
  gh api --paginate "repos/$GH_REPO/actions/runs/$SOURCE_RUN_ID/artifacts?per_page=100" \
    --jq '.artifacts[] | select(.expired == false) | .name' > "$scratch/artifacts"
  if grep -Fx -- "$name" "$scratch/artifacts" >/dev/null; then
    gh run download "$SOURCE_RUN_ID" --name "$name" --dir distribution
  else
    check_archive
    archive release download "mivark-run-$SOURCE_RUN_ID" --pattern 'distribution*' --dir "$scratch"
    (cd "$scratch" && sha256sum --check distribution.tar.gz.sha256)
    mkdir distribution
    tar --extract --gzip --file "$scratch/distribution.tar.gz" --directory distribution
    export MANIFEST_HASH
    MANIFEST_HASH=$(cat "$scratch/distribution.manifest.sha256")
  fi
fi

env_file="$scratch/verified.env"
node scripts/release-distribution.mjs verify distribution "$env_file"
source "$env_file"
cat "$env_file" >> "$GITHUB_ENV"

# Preserve the exact distribution before any public write. An existing archive
# is accepted only when it contains the same manifest and compressed bytes.
check_archive
tar --sort=name --mtime="@$(git show -s --format=%ct "$SOURCE_SHA")" --owner=0 --group=0 --numeric-owner \
  -C distribution -cf - . | gzip -n > "$scratch/distribution.tar.gz"
printf '%s\n' "$MANIFEST_HASH" > "$scratch/distribution.manifest.sha256"
(cd "$scratch" && sha256sum distribution.tar.gz > distribution.tar.gz.sha256)
tag="mivark-run-$SOURCE_RUN_ID"
if ! archive release view "$tag" >/dev/null 2>&1; then
  archive release create "$tag" --title "Mivark $VERSION from run $SOURCE_RUN_ID" \
    --notes "Source SHA $SOURCE_SHA. Manifest SHA-256 $MANIFEST_HASH." --draft
fi
mkdir "$scratch/received"
archive release download "$tag" --pattern 'distribution*' --dir "$scratch/received" 2>/dev/null ||
  [[ "$(archive release view "$tag" --json assets --jq '.assets | length')" == 0 ]]
draft=$(archive release view "$tag" --json isDraft --jq .isDraft)
for asset in "$scratch"/distribution.*; do
  file=$(basename "$asset")
  if [[ -f "$scratch/received/$file" ]]; then
    cmp "$asset" "$scratch/received/$file"
  else
    [[ "$draft" == true ]]
    archive release upload "$tag" "$asset"
  fi
done
if [[ "$draft" == true ]]; then
  archive release edit "$tag" --draft=false --latest=false
fi
