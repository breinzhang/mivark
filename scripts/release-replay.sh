#!/usr/bin/env bash
set -euo pipefail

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
  if [[ ! -s "$scratch/jobs" ]]; then
    echo "Release run $SOURCE_RUN_ID has no successful assembly. Use the original successful assembly or publish a higher version." >&2
    exit 1
  fi
  gh api --paginate "repos/$GH_REPO/actions/runs/$SOURCE_RUN_ID/artifacts?per_page=100" \
    --jq '.artifacts[] | select(.expired == false) | .name' > "$scratch/artifacts"
  if ! grep -Fx -- "$name" "$scratch/artifacts" >/dev/null; then
    echo "Original Actions distribution $name from run $SOURCE_RUN_ID is missing or expired. Publish a higher version using a new release run." >&2
    exit 1
  fi
  if ! gh run download "$SOURCE_RUN_ID" --name "$name" --dir distribution; then
    echo "Could not download the original Actions distribution from run $SOURCE_RUN_ID. Retry the download, or publish a higher version if it is missing or expired." >&2
    exit 1
  fi
fi

env_file="$scratch/verified.env"
node scripts/release-distribution.mjs verify distribution "$env_file"
cat "$env_file" >> "$GITHUB_ENV"
