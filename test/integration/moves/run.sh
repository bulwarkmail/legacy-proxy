#!/usr/bin/env bash
# Moving messages (moves.spec.ts) against a real Dovecot, with the proxy of
# this checkout on :8083. Needs Docker and Node 22, and the packages installed.
# Run from anywhere: test/integration/moves/run.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
HERE="${ROOT}/test/integration/moves"
DOVECOT_IMAGE="${DOVECOT_IMAGE:-dovecot/dovecot:2.3.21@sha256:1c18c756f20d03867077a1b509a6e2e3008ab1eafa56377b6f2eca12dc1ba581}"
WORK="$(mktemp -d)"
PID=""

cleanup() {
  status=$?
  if [ "${status}" -ne 0 ]; then
    [ -f "${WORK}/proxy.log" ] && { echo "== proxy"; tail -n 80 "${WORK}/proxy.log"; }
    echo "== dovecot"; docker logs it-dovecot-moves 2>&1 | tail -n 80 || true
  fi
  [ -n "${PID}" ] && kill "${PID}" 2>/dev/null || true
  docker rm -f it-dovecot-moves >/dev/null 2>&1 || true
  rm -rf "${WORK}"
  exit "${status}"
}
trap cleanup EXIT

docker run -d --name it-dovecot-moves -p 127.0.0.1:27143:143 \
  -v "${ROOT}/test/integration/sieve/dovecot/dovecot.conf:/etc/dovecot/dovecot.conf:ro" \
  "${DOVECOT_IMAGE}" >/dev/null

cd "${ROOT}"
npm run build --silent
PORT=8083 \
DATA_DIR="${WORK}" \
PUBLIC_URL="http://127.0.0.1:8083" \
VAULT_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
SESSION_HMAC_KEY=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBE= \
PROVIDERS_FILE="${HERE}/providers.test.json" \
LOG_LEVEL=info \
  node dist/server.js >"${WORK}/proxy.log" 2>&1 &
PID=$!

wait_for() {
  local what=$1; shift
  for _ in $(seq 1 60); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "${what} did not come up" >&2
  return 1
}
wait_for "the proxy" curl -fsS http://127.0.0.1:8083/healthz
wait_for "Dovecot" bash -c "exec 3<>/dev/tcp/127.0.0.1/27143 && head -c 4 <&3"

MOVES_IT=1 PROXY_URL=http://127.0.0.1:8083 \
  npx vitest run --config vitest.integration.config.ts test/integration/moves
