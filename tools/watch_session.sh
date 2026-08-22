#!/usr/bin/env bash
#
# Watch a session until its data appears, or until the watch times out.
#
#   tools/watch_session.sh 2026 12 Q [minutes]
#
# Written because the previous ad-hoc version parsed curl's output with `rev`,
# which does not exist in this environment. Every call failed, the parse
# produced an empty status code, and the empty code fell through to the "still
# publishing" branch — so the watcher cheerfully reported "not available yet"
# for thirty-five minutes without ever having read a single HTTP response.
#
# The rules that came out of that:
#   * every external command this depends on is checked up front, and a missing
#     one is a hard exit with a message, never a silent fallthrough;
#   * an unrecognised status is its own branch that says so loudly;
#   * the status code is read from a file curl writes, not scraped from a
#     string, so there is nothing to mis-parse.

set -Eeuo pipefail

SPACE="${RLO_SPACE:-https://redlightsoff5-rlotelemetry.hf.space}"
YEAR="${1:?usage: watch_session.sh YEAR ROUND SESSION [minutes]}"
ROUND="${2:?usage: watch_session.sh YEAR ROUND SESSION [minutes]}"
SESSION="${3:?usage: watch_session.sh YEAR ROUND SESSION [minutes]}"
MINUTES="${4:-45}"
INTERVAL="${RLO_WATCH_INTERVAL:-150}"

# ---- dependencies, checked before anything is reported --------------------
missing=()
for cmd in curl date sleep mktemp; do
  command -v "$cmd" >/dev/null 2>&1 || missing+=("$cmd")
done
if [ ${#missing[@]} -gt 0 ]; then
  echo "FATAL: missing required command(s): ${missing[*]}" >&2
  echo "       refusing to watch — a watcher that cannot read a response" >&2
  echo "       reports silence as good news, which is worse than no watcher." >&2
  exit 127
fi

trap 'echo "FATAL: watcher failed at line $LINENO" >&2; exit 1' ERR

body="$(mktemp)"
trap 'rm -f "$body"' EXIT

url="$SPACE/api/v2/overview?year=$YEAR&round=$ROUND&session=$SESSION"
deadline=$(( $(date +%s) + MINUTES * 60 ))

echo "watching $YEAR R$ROUND $SESSION at $SPACE"
echo "  until $(date -u -d "@$deadline" +%H:%M:%S) UTC, every ${INTERVAL}s"

while :; do
  now_label=$(date -u +%H:%M:%S)

  # --write-out puts ONLY the status code on stdout; the payload goes to a
  # file. Nothing to parse, nothing to mis-parse.
  if ! code=$(curl -s -m 120 -o "$body" -w '%{http_code}' "$url"); then
    echo "$now_label  REQUEST FAILED (curl exit $?) — network or DNS, not a session state"
    code=""
  fi

  case "$code" in
    200)
      laps=$(grep -o '"laps":[0-9]*' "$body" | head -1 || true)
      echo "$now_label  HTTP 200  -> AVAILABLE  ${laps:-(laps field not found)}"
      exit 0
      ;;
    502|503|404)
      reason=$(grep -o '"error":"[^"]*"' "$body" | head -1 || true)
      echo "$now_label  HTTP $code  -> not published yet  ${reason:0:110}"
      ;;
    "")
      echo "$now_label  no status code — treating as an ERROR, not as 'still waiting'"
      ;;
    *)
      echo "$now_label  HTTP $code  -> UNEXPECTED status; stopping so it gets looked at" >&2
      exit 2
      ;;
  esac

  [ "$(date +%s)" -ge "$deadline" ] && { echo "timed out after ${MINUTES}m"; exit 3; }
  sleep "$INTERVAL"
done
