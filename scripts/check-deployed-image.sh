#!/usr/bin/env bash
# Read-only check after the operator has deployed the approved GHCR digest.
set -euo pipefail
if [[ $# != 5 || ! $2 =~ @sha256:[0-9a-f]{64}$ || ! $4 =~ @sha256:[0-9a-f]{64}$ || ! $5 =~ ^[0-9a-f]{40}$ ]]; then
  echo "usage: bash scripts/check-deployed-image.sh APP APP_REPO@DIGEST DB DB_REPO@DIGEST GIT_SHA" >&2
  exit 2
fi
check_image() {
  local image_id revision
  image_id=$(docker inspect --type container --format '{{.Image}}' "$1")
  docker image inspect --format '{{json .RepoDigests}}' "$image_id" |
    jq -e --arg image "$2" 'index($image) != null' >/dev/null
  revision=$(docker inspect --type container --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1")
  [[ "$revision" == "$3" ]]
}
check_image "$1" "$2" "$5"
check_image "$3" "$4" "$5"
docker exec "$1" wget -qO- http://127.0.0.1:8080/healthz |
  jq -e --arg revision "$5" '.version == $revision' >/dev/null
docker exec "$1" wget -qO- http://127.0.0.1:8080/readyz >/dev/null
printf 'Verified both image digests, revision %s and application readiness.\n' "$5"
