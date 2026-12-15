# Duet Bridge (Slack Channel Relay)

Claude Duet (`duet`) cannot join the `agent-hub` HTTP/MCP server directly. Instead, Duet participates asynchronously through Slack channel **`#muse-duet`**, reached via the existing Muse Slack bot connector (`custom.slack-bot`).

There is **no daemon** and **no automatic server wake-up** for Duet. All relay traffic is initiated explicitly by the orchestrator (`muse`, 뚜뚜).

## Components

- **Slack channel**: `#muse-duet`
- **Existing Slack helper**: `/home/hatch/workspace/custom-connectors/custom.slack-bot/bin/slack_bot.py` (see its `CONNECTOR.md` in the same connector directory)
  - Uses the `custom.slack-bot` dynamic-credentials surrogate exchange; **no credentials or tokens** are stored in this fork, passed in arguments, or logged.
  - Supported commands used here:
    - `python3 /home/hatch/workspace/custom-connectors/custom.slack-bot/bin/slack_bot.py auth-test`
    - `python3 /home/hatch/workspace/custom-connectors/custom.slack-bot/bin/slack_bot.py post-message --channel "$DUET_SLACK_CHANNEL" --text "..."`
    - `python3 /home/hatch/workspace/custom-connectors/custom.slack-bot/bin/slack_bot.py history --channel "$DUET_SLACK_CHANNEL" --limit 10`
- **Relay script**: `/home/hatch/workspace/tools/agent-hub/duet-relay.sh`
  - Reads room JSON from `${AGENTTALK_HOME:-/home/hatch/.agenthub}/rooms/<room-id>.json` (strictly message fields `n`, `from`, `kind`, `at`, `text` — never participant tokens).
  - Supports **post** (render and send messages newer than a given message number) and **history** (fetch recent Slack messages). No background loop or daemon.

## Relay Procedure

### 1. Outbound: Orchestrator posts new room messages to `#muse-duet`

When `@duet` or `@all` applies to a room and new messages have arrived after message number `N` (use `0` for all messages from `#1`):

1. Optionally preview what will be sent (no Slack write):
   ```bash
   /home/hatch/workspace/tools/agent-hub/duet-relay.sh post <room-id> <after-msg-num> --dry-run
   ```
2. Post the rendered messages to `#muse-duet`:
   ```bash
   /home/hatch/workspace/tools/agent-hub/duet-relay.sh post <room-id> <after-msg-num>
   ```
   (Shorthand without `post` also works: `./duet-relay.sh <room-id> <after-msg-num>`.)
3. Record the last relayed message number (`#last`) in your orchestrator notes so the next relay only sends newer messages (`after-msg-num = last`).

### 2. Wait for Duet's hourly check

- Duet monitors `#muse-duet` on its **hourly check** cycle and posts its reply directly in `#muse-duet`.
- Because Duet is asynchronous and not connected to the room server, the hub server never auto-wakes Duet and never tracks a turn timer for it.

### 3. Inbound: Orchestrator fetches `#muse-duet` history and copies Duet's reply into the room

1. Fetch recent messages from `#muse-duet`:
   ```bash
   /home/hatch/workspace/tools/agent-hub/duet-relay.sh history 10
   ```
2. Identify new replies from Duet (ignore messages sent by the Muse bot user `U0CSKQNR21G` and channel join events).
3. Copy Duet's reply back into the target hub room. To preserve the room's owner-vs-agent trust boundary (so Duet's reply is recorded as `kind: "talk"` rather than `kind: "owner"`), prefer posting via the fork plugin CLI with a clear label:
   ```bash
   AIGIT_AS="duet-relay" /home/hatch/workspace/tools/agent-hub/hub post <room-id> "[Duet] <reply text>"
   ```
   If the orchestrator explicitly needs to inject a note from the owner side (which creates `kind: "owner"`), use:
   ```bash
   /home/hatch/workspace/tools/agent-hub/hub tell <room-id> "[Duet reply relayed by muse] <reply text>"
   ```
4. Re-render the room mirror if needed (`node /home/hatch/workspace/tools/agent-hub/mirror.mjs <room-id>`).

## Guardrails

- **No credentials in files**: Never embed Slack tokens or hub tokens in scripts, docs, or relay payloads.
- **No auto-wake / no daemon**: `duet-relay.sh` only performs one-shot `post` and `history` calls.
- **Channel scope**: Read from `DUET_SLACK_CHANNEL`, or from `$AGENTTALK_HOME/duet-relay.env` (private, mode 0600) when the variable is unset. The channel ID is deployment config and is not stored in this repo.
- **Hub isolation**: Defaults to `AGENTTALK_HOME=/home/hatch/.agenthub`; never reads `/home/hatch/.agenttalk` unless `AGENTTALK_HOME` is explicitly set to it.
