#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE=(docker compose --project-directory "$ROOT" -f "$ROOT/scripts/sync-it/compose.yml")

export MIVARK_IT_S3_ENDPOINT=http://127.0.0.1:19000
export MIVARK_IT_S3_BUCKET=mivark-it
export MIVARK_IT_S3_KEY=mivark-test
export MIVARK_IT_S3_SECRET=mivark-test-secret
export MIVARK_IT_DAV_ENDPOINT=http://127.0.0.1:18080
export MIVARK_IT_DAV_USER=mivark
export MIVARK_IT_DAV_PASS=mivark-test

cleanup() {
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT

sha256_hex() {
  openssl dgst -sha256 -hex | sed 's/^.* //'
}

hmac_sha256_hex() {
  openssl dgst -sha256 -mac hmac -macopt "hexkey:$1" -hex | sed 's/^.* //'
}

# PUT /<bucket> with a SigV4 signature, so the script needs neither an S3 CLI
# nor extra tools inside the service image.
create_bucket() {
  local host amz_date datestamp payload_hash
  host=127.0.0.1:19000
  amz_date="$(date -u +%Y%m%dT%H%M%SZ)"
  datestamp="${amz_date%%T*}"
  payload_hash="$(printf '' | sha256_hex)"

  local signed_headers canonical_request
  signed_headers="host;x-amz-content-sha256;x-amz-date"
  canonical_request="PUT\n/${MIVARK_IT_S3_BUCKET}\n\nhost:${host}\nx-amz-content-sha256:${payload_hash}\nx-amz-date:${amz_date}\n\n${signed_headers}\n${payload_hash}"

  local credential_scope string_to_sign
  credential_scope="${datestamp}/us-east-1/s3/aws4_request"
  string_to_sign="AWS4-HMAC-SHA256\n${amz_date}\n${credential_scope}\n$(printf '%b' "$canonical_request" | sha256_hex)"

  local signing_key
  signing_key="$(printf '%s' "$datestamp" | openssl dgst -sha256 -hmac "AWS4${MIVARK_IT_S3_SECRET}" -hex | sed 's/^.* //')"
  signing_key="$(printf '%s' us-east-1 | hmac_sha256_hex "$signing_key")"
  signing_key="$(printf '%s' s3 | hmac_sha256_hex "$signing_key")"
  signing_key="$(printf '%s' aws4_request | hmac_sha256_hex "$signing_key")"

  local signature
  signature="$(printf '%b' "$string_to_sign" | hmac_sha256_hex "$signing_key")"

  local status
  status="$(curl -sS --noproxy 127.0.0.1,localhost -o /dev/null -w '%{http_code}' -X PUT \
    -H "x-amz-date: ${amz_date}" \
    -H "x-amz-content-sha256: ${payload_hash}" \
    -H "Authorization: AWS4-HMAC-SHA256 Credential=${MIVARK_IT_S3_KEY}/${credential_scope}, SignedHeaders=${signed_headers}, Signature=${signature}" \
    "http://${host}/${MIVARK_IT_S3_BUCKET}")"
  [ "$status" = "200" ] || [ "$status" = "409" ]
}

"${COMPOSE[@]}" up -d --wait

# The service reports healthy before it accepts the bucket API, so retry briefly.
ready=0
for _ in $(seq 1 30); do
  if create_bucket; then
    ready=1
    break
  fi
  sleep 1
done
[ "$ready" = 1 ] || { echo "s3 service did not accept CreateBucket" >&2; exit 1; }

NO_PROXY=127.0.0.1,localhost cargo test --manifest-path "$ROOT/src-tauri/Cargo.toml" sync:: -- --ignored --test-threads=1 --nocapture
