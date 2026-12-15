#!/usr/bin/env bash
set -euo pipefail

# Duet Slack relay helper for agent-hub (one-shot post + history; no daemon).
# Uses only the existing Muse Slack bot helper (custom.slack-bot); no credentials stored here.
#
# Usage:
#   duet-relay.sh post <room-id> <after-msg-num> [--dry-run]
#   duet-relay.sh <room-id> <after-msg-num> [--dry-run]
#   duet-relay.sh history [limit]

AGENTTALK_HOME="${AGENTTALK_HOME:-/home/hatch/.agenthub}"
# Channel ID is deployment config, not source: take it from the environment,
# or from $AGENTTALK_HOME/duet-relay.env (private, mode 0600) when unset.
if [[ -z "${DUET_SLACK_CHANNEL:-}" && -f "$AGENTTALK_HOME/duet-relay.env" ]]; then
  # shellcheck disable=SC1091
  source "$AGENTTALK_HOME/duet-relay.env"
fi
SLACK_CHANNEL="${DUET_SLACK_CHANNEL:-}"
if [[ -z "$SLACK_CHANNEL" ]]; then
  echo "Error: DUET_SLACK_CHANNEL is not set and $AGENTTALK_HOME/duet-relay.env does not define it" >&2
  exit 1
fi
SLACK_HELPER="${SLACK_HELPER:-/home/hatch/workspace/custom-connectors/custom.slack-bot/bin/slack_bot.py}"

usage() {
  cat <<'EOF'
Usage:
  duet-relay.sh post <room-id> <after-msg-num> [--dry-run]
  duet-relay.sh <room-id> <after-msg-num> [--dry-run]
  duet-relay.sh history [limit]

Environment overrides:
  AGENTTALK_HOME      Hub data dir (default: /home/hatch/.agenthub)
  DUET_SLACK_CHANNEL  Slack channel ID (required; or set it in $AGENTTALK_HOME/duet-relay.env)
  SLACK_HELPER        Path to slack_bot.py
EOF
}

if [[ $# -lt 1 ]]; then
  usage >&2
  exit 1
fi

case "$1" in
  -h|--help|help)
    usage
    exit 0
    ;;
  history)
    LIMIT="${2:-10}"
    if ! [[ "$LIMIT" =~ ^[0-9]+$ ]] || [[ "$LIMIT" -lt 1 ]]; then
      echo "Error: limit must be a positive integer (got: $LIMIT)" >&2
      exit 1
    fi
    if [[ ! -f "$SLACK_HELPER" ]]; then
      echo "Error: Slack helper not found: $SLACK_HELPER" >&2
      exit 1
    fi
    exec python3 "$SLACK_HELPER" history --channel "$SLACK_CHANNEL" --limit "$LIMIT"
    ;;
  post)
    shift
    ;;
esac

if [[ $# -lt 2 ]]; then
  usage >&2
  exit 1
fi

ROOM_ID="$1"
AFTER_N="$2"
DRY_RUN="0"
if [[ "${3:-}" == "--dry-run" ]]; then
  DRY_RUN="1"
elif [[ -n "${3:-}" ]]; then
  echo "Error: unexpected argument: $3" >&2
  usage >&2
  exit 1
fi

if ! [[ "$ROOM_ID" =~ ^[a-zA-Z0-9_-]+$ ]]; then
  echo "Error: invalid room id: $ROOM_ID" >&2
  exit 1
fi

if ! [[ "$AFTER_N" =~ ^[0-9]+$ ]]; then
  echo "Error: message number must be a non-negative integer (got: $AFTER_N)" >&2
  exit 1
fi

ROOM_FILE="${AGENTTALK_HOME}/rooms/${ROOM_ID}.json"
if [[ ! -f "$ROOM_FILE" ]]; then
  echo "Error: room file not found for room id: $ROOM_ID" >&2
  exit 1
fi

# Render strictly from safe message fields (n, from, kind, at, text); never read people/tokens.
PAYLOAD="$(ROOM_FILE="$ROOM_FILE" ROOM_ID="$ROOM_ID" AFTER_N="$AFTER_N" node -e '
const fs = require("node:fs");
const roomFile = process.env.ROOM_FILE;
const roomId = process.env.ROOM_ID;
const afterN = Number(process.env.AFTER_N);
const raw = JSON.parse(fs.readFileSync(roomFile, "utf8"));
const title = String(raw.title || raw.topic || roomId).replace(/\s+/g, " ").trim();
const msgs = (Array.isArray(raw.messages) ? raw.messages : [])
  .map((m, i) => ({
    n: typeof m?.n === "number" ? m.n : i + 1,
    from: String(m?.from ?? ""),
    kind: String(m?.kind ?? "talk"),
    at: typeof m?.at === "number" ? m.at : 0,
    text: String(m?.text ?? "").trim(),
  }))
  .filter((m) => m.n > afterN);

if (!msgs.length) {
  process.exit(0);
}

const fmtTime = (ms) => (ms > 0 ? new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z") : "");
const firstN = msgs[0].n;
const lastN = msgs[msgs.length - 1].n;
const header = `[agent-hub relay | room ${roomId} (${title}) | msgs #${firstN}..#${lastN}]`;
const blocks = msgs.map((m) => `#${m.n} [${m.from} | ${m.kind}${m.at ? " | " + fmtTime(m.at) : ""}]\n${m.text || "(empty)"}`);
let out = header + "\n\n" + blocks.join("\n\n");
const MAX_LEN = 3800;
if (out.length > MAX_LEN) {
  out = out.slice(0, MAX_LEN - 48) + "\n\n...(truncated; see agent-hub mirror for full text)";
}
process.stdout.write(out);
')"

if [[ -z "$PAYLOAD" ]]; then
  echo "No new messages in room ${ROOM_ID} after #${AFTER_N}; nothing posted."
  exit 0
fi

if [[ "$DRY_RUN" == "1" ]]; then
  printf '%s\n' "$PAYLOAD"
  exit 0
fi

if [[ ! -f "$SLACK_HELPER" ]]; then
  echo "Error: Slack helper not found: $SLACK_HELPER" >&2
  exit 1
fi

exec python3 "$SLACK_HELPER" post-message --channel "$SLACK_CHANNEL" --text "$PAYLOAD"
