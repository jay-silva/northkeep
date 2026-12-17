#!/usr/bin/env bash
set -uo pipefail

SYNC_URL="${SYNC_URL:-https://northkeep-sync-server.vercel.app}"
CONNECTOR_URL="${CONNECTOR_URL:-https://northkeep-connector-server.vercel.app}"
PROBE_TOKEN="probe-$(openssl rand -hex 24)"
CURL=(curl --silent --show-error --max-time 25 --retry 2 --retry-connrefused)

failures=0
pass() { printf '  ok    %-40s %s\n' "$1" "$2"; }
fail() { printf '  FAIL  %-40s %s\n' "$1" "$2"; failures=$((failures + 1)); }

check() {
  local name="$1" expected="$2" needle="$3"; shift 3
  local out body status
  out="$("${CURL[@]}" --output - --write-out '\n%{http_code}' "$@" 2>&1)"
  status="${out##*$'\n'}"
  body="${out%$'\n'*}"
  body="${body//$'\n'/ }"
  if [[ "$status" != "$expected" ]]; then
    if [[ "$body" == *FUNCTION_INVOCATION_FAILED* ]]; then
      fail "$name" "HTTP $status FUNCTION_INVOCATION_FAILED (the function crashed before handling the request)"
    else
      fail "$name" "HTTP $status, expected $expected: ${body:0:120}"
    fi
    return
  fi
  if [[ -n "$needle" && "$body" != *"$needle"* ]]; then
    fail "$name" "HTTP $status but body lacks $needle: ${body:0:120}"
    return
  fi
  pass "$name" "HTTP $status"
}

echo "==> sync server: $SYNC_URL"
check "GET /nope" 404 '"error"' "$SYNC_URL/nope"
check "GET /api/status (unsubscribed probe)" 402 '"subscribe":true' \
  -H "Authorization: Bearer $PROBE_TOKEN" "$SYNC_URL/api/status"
check "POST /api/entitlement (probe)" 200 '"active":false' \
  -X POST -H "Authorization: Bearer $PROBE_TOKEN" "$SYNC_URL/api/entitlement"

echo "==> connector server: $CONNECTOR_URL"
check "POST /mcp (unknown bearer)" 401 '' \
  -X POST -H 'content-type: application/json' -H "Authorization: Bearer $PROBE_TOKEN" \
  --data '{"jsonrpc":"2.0","id":1,"method":"ping"}' "$CONNECTOR_URL/mcp"

PASTE_URL="${PASTE_URL:-https://mcp.northkeep.ai}"
echo "==> address shown to people: $PASTE_URL"
check "GET sign-in metadata" 200 "\"resource\":\"$PASTE_URL/mcp\"" \
  "$PASTE_URL/.well-known/oauth-protected-resource"
check "POST /mcp (unknown bearer)" 401 '' \
  -X POST -H 'content-type: application/json' -H "Authorization: Bearer $PROBE_TOKEN" \
  --data '{"jsonrpc":"2.0","id":1,"method":"ping"}' "$PASTE_URL/mcp"

if (( failures > 0 )); then
  echo "PROBE FAILED: $failures check(s) failed."
  exit 1
fi
echo "PROBE OK: all checks passed."
