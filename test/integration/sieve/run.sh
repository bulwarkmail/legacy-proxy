#!/usr/bin/env bash
# Sieve integration tests (sieve.spec.ts): two Dovecot containers, one with
# and one without `include`, a Stalwart one, and three proxies against them:
#
# - :8080 this checkout, the one under test
# - :8081 OLD_REF, the last main before RFC 9661 support, which writes the
#   responder's script as `bulwark-vacation` and records the script it took
#   the slot from
# - :8082 V1_REF, the 1.0.0 release, which writes it without that record
#
# The old proxies write an account's setup as existing installs have it; the
# one under test has to carry it on. Needs Docker, Node 22 and the full git
# history (for the two refs). Run from anywhere: test/integration/sieve/run.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
HERE="${ROOT}/test/integration/sieve"
OLD_REF="${OLD_REF:-f7fc54ae75e1151994210c9f038abb898eb770a0}"
V1_REF="${V1_REF:-v1.0.0}"
DOVECOT_IMAGE="${DOVECOT_IMAGE:-dovecot/dovecot:2.3.21}"
STALWART_IMAGE="${STALWART_IMAGE:-stalwartlabs/stalwart:v0.16}"
# Test accounts only; Stalwart refuses a short or common password.
STALWART_PASS="quiet-harbor-lantern-42"
WORK="$(mktemp -d)"
PIDS=()

cleanup() {
  status=$?
  if [ "${status}" -ne 0 ]; then
    for log in "${WORK}"/proxy-*.log; do
      [ -f "${log}" ] && { echo "== ${log##*/}"; tail -n 80 "${log}"; }
    done
    for c in it-dovecot it-dovecot-noinclude it-stalwart; do
      echo "== ${c}"; docker logs "${c}" 2>&1 | tail -n 80 || true
    done
  fi
  for pid in "${PIDS[@]}"; do kill "${pid}" 2>/dev/null || true; done
  docker rm -f it-dovecot it-dovecot-noinclude it-stalwart >/dev/null 2>&1 || true
  for dir in "${WORK}/old" "${WORK}/v1"; do
    [ -d "${dir}" ] && git -C "${ROOT}" worktree remove --force "${dir}" >/dev/null 2>&1 || true
  done
  rm -rf "${WORK}"
  exit "${status}"
}
trap cleanup EXIT

dovecot() {
  local name=$1 prefix=$2 extra=$3
  docker run -d --name "${name}" \
    -p "127.0.0.1:${prefix}143:143" -p "127.0.0.1:${prefix}190:4190" -p "127.0.0.1:${prefix}024:24" \
    -v "${HERE}/dovecot/dovecot.conf:/etc/dovecot/dovecot.conf:ro" \
    -v "${HERE}/dovecot/capture-mail:/usr/local/bin/capture-mail:ro" \
    ${extra:+-v "${HERE}/dovecot/${extra}:/etc/dovecot/extra.conf:ro"} \
    "${DOVECOT_IMAGE}" >/dev/null
}
echo "== starting Dovecot (${DOVECOT_IMAGE})"
dovecot it-dovecot 24 ""
dovecot it-dovecot-noinclude 25 no-include.conf

echo "== starting Stalwart (${STALWART_IMAGE})"
bash "${HERE}/stalwart/prepare-stalwart-cli.sh" >/dev/null
docker build --quiet --build-arg STALWART_IMAGE="${STALWART_IMAGE}" -t legacy-proxy-it-stalwart "${HERE}/stalwart" >/dev/null
docker run -d --name it-stalwart \
  -p 127.0.0.1:26143:143 -p 127.0.0.1:26190:4190 -p 127.0.0.1:26025:25 -p 127.0.0.1:26080:8080 \
  -e STALWART_RECOVERY_ADMIN="admin:${STALWART_PASS}-admin" -e TEST_ACCOUNT_PASSWORD="${STALWART_PASS}" \
  legacy-proxy-it-stalwart >/dev/null

build_ref() {
  local ref=$1 dir=$2
  echo "== building ${ref}"
  git -C "${ROOT}" worktree add --quiet --detach "${dir}" "${ref}"
  (cd "${dir}" && npm ci --no-audit --no-fund --loglevel=error && npm run build --silent)
}
build_ref "${OLD_REF}" "${WORK}/old"
build_ref "${V1_REF}" "${WORK}/v1"
echo "== building this checkout"
(cd "${ROOT}" && npm run build --silent)

start_proxy() {
  local dir=$1 port=$2
  mkdir -p "${WORK}/data-${port}"
  PORT="${port}" \
  DATA_DIR="${WORK}/data-${port}" \
  PUBLIC_URL="http://127.0.0.1:${port}" \
  VAULT_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
  SESSION_HMAC_KEY=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBE= \
  PROVIDERS_FILE="${HERE}/providers.test.json" \
  LOG_LEVEL=info \
    node "${dir}/dist/server.js" >"${WORK}/proxy-${port}.log" 2>&1 &
  PIDS+=($!)
}
start_proxy "${ROOT}" 8080
start_proxy "${WORK}/old" 8081
start_proxy "${WORK}/v1" 8082

wait_for() {
  local what=$1; shift
  for _ in $(seq 1 60); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "${what} did not come up" >&2
  return 1
}
for port in 8080 8081 8082; do
  wait_for "proxy on :${port}" curl -fsS "http://127.0.0.1:${port}/healthz"
done
for port in 24190 25190; do
  wait_for "ManageSieve on :${port}" bash -c "exec 3<>/dev/tcp/127.0.0.1/${port} && head -c 1 <&3"
done
wait_for "Stalwart's accounts" curl -fsS -u "alice@example.org:${STALWART_PASS}" http://127.0.0.1:26080/jmap/session
# Stalwart's ManageSieve offers PLAIN without TLS only from the start after the bootstrap.
docker restart it-stalwart >/dev/null
wait_for "Stalwart's ManageSieve with PLAIN" bash -c \
  "exec 3<>/dev/tcp/127.0.0.1/26190 && timeout 5 grep -m1 -q '\"SASL\" \"PLAIN' <&3"

echo "== running sieve.spec.ts"
cd "${ROOT}"
SIEVE_IT=1 \
STALWART_PASS="${STALWART_PASS}" \
PROXY_URL=http://127.0.0.1:8080 \
OLD_PROXY_URL=http://127.0.0.1:8081 \
V1_PROXY_URL=http://127.0.0.1:8082 \
  npx vitest run --config vitest.integration.config.ts test/integration/sieve
