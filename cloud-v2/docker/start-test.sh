#!/usr/bin/env bash
# Starts Core and Runtime from a built image and waits for both to be ready.
# Then checks what the image's user can write: /tmp, a mounted storage folder,
# and packages/core (the Azure installer's admin script goes there), and
# nothing else in /app.
#
# It uses its own Docker network and throwaway databases, and no secret.
# Usage: start-test.sh <image>
set -euo pipefail

image=$1
run="cloud-v2-start-test-$$"

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    for name in core runtime; do
      echo "--- $name"
      docker logs --tail 60 "$run-$name" 2>&1 || true
    done
  fi
  docker rm -f -v "$run-core" "$run-runtime" "$run-mongo" "$run-redis" >/dev/null 2>&1 || true
  docker network rm "$run" >/dev/null 2>&1 || true
}
trap cleanup EXIT

wait_for() {
  local what=$1
  shift
  for _ in $(seq 1 60); do
    if "$@" >/dev/null 2>&1; then
      echo "$what: ready"
      return
    fi
    sleep 2
  done
  echo "$what is not ready after two minutes" >&2
  return 1
}

answers() { # <service> <url>
  docker exec "$run-$1" bun -e "process.exit((await fetch('$2')).ok ? 0 : 1)"
}

docker network create "$run" >/dev/null
docker run -d --name "$run-redis" --network "$run" --network-alias redis redis:7-alpine >/dev/null
docker run -d --name "$run-mongo" --network "$run" --network-alias mongo mongo:7 --replSet rs0 --bind_ip_all >/dev/null
wait_for "Mongo" docker exec "$run-mongo" mongosh --quiet --eval \
  "try { rs.status() } catch (e) { rs.initiate({_id: 'rs0', members: [{_id: 0, host: 'mongo:27017'}]}) } quit(db.hello().isWritablePrimary ? 0 : 1)"

docker run -d --name "$run-core" --network "$run" \
  -e PORT=3000 -e MONGO_URL="mongodb://mongo:27017/start-test?replicaSet=rs0" \
  "$image" bun packages/core/src/index.ts >/dev/null
# Runtime won't start without an issuer to check tokens against. Nobody signs in here.
issuers='[{"issuer":"start-test","fixedTenantId":"start-test","jwksUrl":"http://127.0.0.1:9/keys"}]'
docker run -d --name "$run-runtime" --network "$run" \
  -e PORT=3001 -e REDIS_URL=redis://redis:6379 -e CLOUD_RUNTIME_AUTH_ISSUERS="$issuers" \
  "$image" bun packages/runtime/src/index.ts >/dev/null

wait_for "Core" answers core http://127.0.0.1:3000/ready
wait_for "Runtime" answers runtime http://127.0.0.1:3001/ready
answers core http://127.0.0.1:3000/healthz
answers runtime http://127.0.0.1:3001/healthz

# A folder on a disk of its own, open to every user, as Azure Files mounts it.
docker run --rm --tmpfs /mnt/core-attachments:mode=0777 "$image" bash -c '
  set -e
  [ "$(id -u)" -ne 0 ] || { echo "The image runs as root" >&2; exit 1; }
  for folder in /tmp /mnt/core-attachments /app/cloud-v2/packages/core; do
    echo ok > "$folder/start-test" && [ "$(cat "$folder/start-test")" = ok ] && rm "$folder/start-test"
  done
  for folder in /app /app/cloud-v2 /app/cloud-v2/packages/core/src /app/admin-dist; do
    [ ! -w "$folder" ] || { echo "$folder can be changed by the services" >&2; exit 1; }
  done'
echo "The image starts Core and Runtime as a normal user, and only the expected folders can be written."
