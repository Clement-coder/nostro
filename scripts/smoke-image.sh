#!/usr/bin/env bash
# Smoke-test a nostro container image: migrate, serve, 401 without a key,
# health endpoint responds, stops cleanly. Usage: scripts/smoke-image.sh <image>
set -euo pipefail

IMAGE="${1:?usage: smoke-image.sh <image>}"
NAME="nostro-smoke-$$"
DATA="$(mktemp -d)"
PORT="${PORT:-8080}"
KEY="smoke-$(openssl rand -hex 24)"
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$DATA"' EXIT

echo "arch: $(docker image inspect "$IMAGE" --format '{{.Architecture}}')"

# 1. migrate (also proves native deps load on this architecture)
docker run --rm -v "$DATA:/data" "$IMAGE" migrate

# 2. serve (default CMD) with required API key config and published port
docker run -d --name "$NAME" -v "$DATA:/data" -p "127.0.0.1:${PORT}:8080" \
  -e "NOSTRO_API_KEYS=ci:${KEY}" "$IMAGE"

# 3. wait for HTTP server / health
for i in $(seq 1 30); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/v1/health" || true)
  [ "$code" = "200" ] && break
  sleep 1
done
[ "${code:-000}" = "200" ] || { echo "health check failed (last: ${code:-none})"; docker logs "$NAME"; exit 1; }

# 4. 401 without a key on a protected route
code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/v1/movements" || true)
[ "$code" = "401" ] || { echo "expected 401, got $code"; docker logs "$NAME"; exit 1; }

# 5. clean stop
docker stop -t 10 "$NAME" >/dev/null
exit_code=$(docker inspect --format '{{.State.ExitCode}}' "$NAME")
[ "$exit_code" = "0" ] || { echo "unclean stop, exit code $exit_code"; docker logs "$NAME"; exit 1; }
docker logs "$NAME" | grep -q '^Stopped\.$'

echo "smoke OK"
