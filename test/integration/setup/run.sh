#!/usr/bin/env bash
# The setup from nothing to a delivered mail, against real servers: starts
# compose.bulwark.yml as it is shipped (with this checkout's proxy image) and
# the mail server in mail/, then does through the admin API what Bulwark's
# setup does, and checks the one-address layout with and without HTTPS.
#
# Needs Docker, curl, jq and openssl, and ports 80 and 443. With KEEP=1 the
# containers stay up: open http://bulwark.localhost/proxy/.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "${HERE}/../../.." && pwd)"
cd "${ROOT}"
export DOMAIN="${DOMAIN:-}"
export COMPOSE_PROJECT_NAME=bulwark
APP=(docker compose --progress quiet --project-directory "${ROOT}" -f compose.bulwark.yml -f "${HERE}/app.override.yml")
MAIL=(docker compose --progress quiet --project-name setup-it-mail -f "${HERE}/mail/compose.yml")
PASS=harbor-lantern-42

cleanup() {
  status=$?
  if [ "${status}" -ne 0 ]; then
    { "${APP[@]}" logs --tail 40 legacy-proxy caddy; "${MAIL[@]}" logs --tail 40; echo "FAILED at: ${NOW:-the start}"; } >&2 || true
  fi
  if [ -z "${KEEP:-}" ]; then
    "${MAIL[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
    "${APP[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  exit "${status}"
}
trap cleanup EXIT

check() { # check <what> <expected> <got>
  NOW=$1
  if [ "$2" = "$3" ]; then echo "ok    $1"; else printf 'FAIL  %s\n  expected: %s\n  got:      %s\n' "$1" "$2" "$3" >&2; exit 1; fi
}

bash "${HERE}/certs.sh"
docker build -q -t ghcr.io/bulwarkmail/legacy-proxy:1 . >/dev/null
"${APP[@]}" up -d --wait
"${MAIL[@]}" build -q
"${MAIL[@]}" up -d --wait

# From Bulwark's container, with the token it shares, as its setup asks.
api() { # api <method> <path> [json]
  "${APP[@]}" exec -T webmail node -e '
    const [method, path, body] = process.argv.slice(1);
    const token = require("fs").readFileSync(process.env.LEGACY_PROXY_TOKEN_FILE, "utf8").trim();
    fetch(process.env.LEGACY_PROXY_URL + "/api/admin/v1" + path, {
      method, body, headers: { authorization: "Bearer " + token, ...(body ? { "content-type": "application/json" } : {}) },
    }).then(async (r) => console.log((await r.text()) || r.status));' "$@"
}

check "nothing is set up at first" "false app" "$(api GET /state | jq -r '"\(.configured) \(.servers.source)"')"
suggested="$(api POST /suggest '{"query":"anna@example.test"}')"
check "every service is found" "993 465 4190 443 443 Dovecot" \
  "$(jq -r '[.server.imap.port, .server.smtp.port, .server.sieve.port, .server.carddav.port, .server.caldav.port, .software] | join(" ")' <<<"${suggested}")"
login() { jq -c --arg p "$1" '{server: .server, username: "anna@example.test", password: $p}' <<<"${suggested}"; }
check "a wrong password is tried once" "failed:wrong_password skipped:sign_in_first skipped:sign_in_first skipped:sign_in_first skipped:sign_in_first" \
  "$(api POST /test "$(login wrong)" | jq -r '[.results[] | "\(.status):\(.code)"] | join(" ")')"
check "the right one works everywhere" "true ok ok ok ok ok" \
  "$(api POST /test "$(login "${PASS}")" | jq -r '[.ok, .results[].status] | join(" ")')"
check "the wrong name is told apart" "tls_name mail.example.test" \
  "$(api POST /test "$(login "${PASS}" | jq -c '.server.imap.host = "wrong-name.example.test" | .services = ["imap"]')" | jq -r '.results[0] | "\(.code) \(.params.names[0])"')"
check "the server is saved" "mail-example-test" "$(api POST /servers "$(jq -c .server <<<"${suggested}")" | jq -r .id)"
check "and reachable" "true" "$(api POST /check '{}' | jq -r '[.servers[].services[].reachable] | all')"

# Without DOMAIN the containers are there for this machine only.
check "the web server is published where it should be" "$([ -n "${DOMAIN}" ] && echo 0.0.0.0:80 || echo 127.0.0.1:80)" \
  "$("${APP[@]}" port caddy 80)"

# From outside, at the one address.
HOST="${DOMAIN:-bulwark.localhost}"
URL="$([ -n "${DOMAIN}" ] && echo https || echo http)://${HOST}"
web() { curl -sk --max-time 20 --resolve "${HOST}:80:127.0.0.1" --resolve "${HOST}:443:127.0.0.1" "$@"; }
check "a browser is asked for a login by the proxy" 'Bearer realm="legacy-proxy"' \
  "$(web -L -o /dev/null -w '%header{www-authenticate}' -H 'Sec-Fetch-Mode: cors' "${URL}/.well-known/jmap")"
check "the proxy's page is there" 200 "$(web -o /dev/null -w '%{http_code}' "${URL}/proxy/")"
check "the admin API is not: Bulwark answers there" 0 "$(web "${URL}/api/admin/v1/state" | grep -c '"code":"unauthorized"' || true)"
session="$(web -L --location-trusted -u "anna@example.test:${PASS}" "${URL}/.well-known/jmap")"
check "the session names the public address" "${URL}/jmap" "$(jq -r .apiUrl <<<"${session}")"

jmap() { web -u "$1:${PASS}" -H 'Content-Type: application/json' -d "$2" "${URL}/jmap"; }
USING='"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:mail","urn:ietf:params:jmap:submission","urn:ietf:params:jmap:contacts","urn:ietf:params:jmap:calendars"]'
me="$(jq -r '.accounts | keys[0]' <<<"${session}")"
found="$(jmap anna@example.test "{${USING},\"methodCalls\":[[\"Mailbox/get\",{\"accountId\":\"${me}\"},\"0\"],[\"Identity/get\",{\"accountId\":\"${me}\"},\"1\"],[\"AddressBook/get\",{\"accountId\":\"${me}\"},\"2\"],[\"Calendar/get\",{\"accountId\":\"${me}\"},\"3\"]]}")"
check "mail, contacts and calendars answer" "Mailbox/get Identity/get AddressBook/get Calendar/get" "$(jq -r '[.methodResponses[][0]] | join(" ")' <<<"${found}")"
drafts="$(jq -r '.methodResponses[0][1].list[] | select(.role == "drafts") | .id' <<<"${found}")"
identity="$(jq -r '.methodResponses[1][1].list[0].id' <<<"${found}")"
subject="Setup test $$"
sent="$(jmap anna@example.test "{${USING},\"methodCalls\":[[\"Email/set\",{\"accountId\":\"${me}\",\"create\":{\"d\":{\"mailboxIds\":{\"${drafts}\":true},\"from\":[{\"email\":\"anna@example.test\"}],\"to\":[{\"email\":\"ben@example.test\"}],\"subject\":\"${subject}\",\"bodyValues\":{\"t\":{\"value\":\"It works.\"}},\"textBody\":[{\"partId\":\"t\",\"type\":\"text/plain\"}]}}},\"0\"],[\"EmailSubmission/set\",{\"accountId\":\"${me}\",\"create\":{\"s\":{\"emailId\":\"#d\",\"identityId\":\"${identity}\"}}},\"1\"]]}")"
check "a mail is sent" "true" "$(jq -r '.methodResponses[1][1].created.s.id != null' <<<"${sent}")"
other="$(web -L --location-trusted -u "ben@example.test:${PASS}" "${URL}/.well-known/jmap" | jq -r '.accounts | keys[0]')"
got=0
for _ in $(seq 1 20); do
  got="$(jmap ben@example.test "{${USING},\"methodCalls\":[[\"Email/query\",{\"accountId\":\"${other}\",\"filter\":{\"subject\":\"${subject}\"}},\"0\"]]}" | jq -r '.methodResponses[0][1].ids | length')"
  [ "${got}" = 1 ] && break
  sleep 1
done
check "and arrives" 1 "${got}"

# Changing the server signs people out, and nothing they made here is lost.
IDENTITIES="{${USING},\"methodCalls\":[[\"Identity/get\",{\"accountId\":\"${me}\"},\"0\"],[\"Mailbox/get\",{\"accountId\":\"${me}\"},\"1\"],[\"Email/query\",{\"accountId\":\"${me}\"},\"2\"]]}"
jmap anna@example.test "{${USING},\"methodCalls\":[[\"Identity/set\",{\"accountId\":\"${me}\",\"update\":{\"${identity}\":{\"textSignature\":\"Anna\"}},\"create\":{\"a\":{\"name\":\"Shop\",\"email\":\"shop@example.test\",\"textSignature\":\"The shop\"}}},\"0\"]]}" >/dev/null
made() { jmap anna@example.test "${IDENTITIES}" | jq -c '[[.methodResponses[0][1].list[] | [.id, .email, .textSignature]], [.methodResponses[1][1].list[].id], .methodResponses[2][1].ids]'; }
before="$(made)"
check "an identity and two signatures are there" '[["anna@example.test","Anna"],["shop@example.test","The shop"]]' "$(jq -c '[.[0][] | .[1:]]' <<<"${before}")"
saved="$(api GET /servers | jq -c '.servers[0]')"
change() { # change <what> <jq filter>
  local next; next="$(jq -c "$2" <<<"${saved}")"
  check "$1: the API says how many are signed out" 2 "$(api POST /servers/mail-example-test/preview "${next}" | jq -r .signedOut)"
  check "$1: they are, and keep their accounts" "2 2" "$(api PUT /servers/mail-example-test "${next}" | jq -r .signedOut) $(api GET /servers | jq -r '.servers[0].accounts')"
}
again() { # again <what>: everybody signs in again and finds everything
  check "$1: identities, signatures, folders and mails are the same" "${before}" "$(made)"
  jmap ben@example.test "{${USING},\"methodCalls\":[]}" >/dev/null
}
change "another port for sending" '.smtp.port = 587 | .smtp.security = "starttls"'
again "another port for sending"
change "another port for reading" '.smtp.port = 587 | .smtp.security = "starttls" | .imap.port = 143 | .imap.security = "starttls"'
again "another port for reading"
"${APP[@]}" exec -T legacy-proxy sh -c 'rm "${DATA_DIR}/settings.json" && node dist/admin/reset-password.js' >/dev/null
check "resetting the password without a settings file keeps the servers" "mail-example-test null" \
  "$("${APP[@]}" exec -T legacy-proxy sh -c 'cat "${DATA_DIR}/settings.json"' | jq -r '.servers | keys[0]') $(api GET /state | jq -r .servers.problem)"
change "another host" '.smtp.port = 587 | .smtp.security = "starttls" | .imap.host = "wrong-name.example.test"'
check "no stored login reaches a host with a wrong certificate" "tls_name" "$(api POST /check '{}' | jq -r '.servers[0].services[0].code')"
moved="${saved}"
check "a metadata address is refused" "imap.host address_blocked" \
  "$(api PUT /servers/mail-example-test "$(jq -c '.imap.host = "169.254.169.254"' <<<"${moved}")" | jq -r '.error.fields[0] | "\(.field) \(.code)"')"
echo "all good${KEEP:+, still running at ${URL}}"
