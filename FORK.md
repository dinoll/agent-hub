# agent-hub (Fork of aigit)

- **Upstream**: `aigit` `0.6.6`
- **Upstream Commit**: `d55a8b178fa7b2b0d2a7d43057e1986981401765`
- **Fork Date**: `2026-12-15`

## Separation from Upstream aigit

This fork runs completely isolated from the original `aigit` installation (`/home/hatch/workspace/tools/aigit`, `/home/hatch/.agenttalk`, port `48610`) by setting environment variables:

- `AGENTTALK_HOME=/home/hatch/.agenthub` — data directory (config, tokens, rooms, logs)
- `AGENTTALK_PORT=48710` — main HTTP server port (and derived offset ports: `48711` `RPORT` conditional SSH reverse tunnel, `48720` Tailscale HTTP conditional; port `48730` web guest server was removed in chunk 3b-2)
- `AGENTTALK_BIND=127.0.0.1` — configurable listen address (default `127.0.0.1`; see Chunk 3a Tailnet note below)
- `AGENTTALK_ALLOWED_HOSTS=muse:48710` — extra `Host` header entries accepted alongside auto-detected Tailscale IPv4 and VM hostname
- `AGENTTALK_NO_AUTOUPDATE=1` — kept in `start-hub.sh` / `hub` for safety; all auto-update and upstream-fetch code paths were removed in chunk 3b-2

## Roster (`roster.json`, `roster.md`)

Defines the six hub agents (`Muse`, `Claude`, `Gemini`, `Duet`, `Dots`, `Genexis`) and `@name` / `@all` routing rules per spec sections 5.1–5.3:

- **Active**: `muse` (뚜뚜, main orchestrator & room owner), `claude` (Claude Code CLI via headless `claude -p` + fork MCP), `gemini` (Antigravity CLI `agy` via headless `agy -p` + fork MCP), and `duet` (Claude Duet via async Slack relay only).
- **Placeholders**: `dots` (`dots-bridge.mjs` kept as upstream template only, not planned) and `genexis` (Gemini agent, planned once CLI/MCP interface is confirmed).
- **Headless spawn model**: Because `machine: 'tool'` participants cannot be woken by `@` in upstream `room.mjs :: turnable()`, `@name` means the orchestrator spawns a fresh headless `-p` session (`claude -p` / `agy -p`), not waking a live session. `@all` sequentially spawns only the active agents actually needed (never all at once by default). `Duet` is async-only via Slack `#muse-duet` (hourly check at :17 during working hours).
- **Global call budget**: Server `HOPS = 6` (with `chatPost` reset hole fixed) plus orchestrator limits of at most **10 automatic agent-to-agent calls per owner message** and **30/hour per room (60/hour global)**.

## Mirror & Static Spectator View (`mirror.mjs`)

- Reads room JSON files from `${AGENTTALK_HOME:-/home/hatch/.agenthub}/rooms` (never defaults to `/home/hatch/.agenttalk`) and strictly projects safe message fields (`n`, `from`, `text`, `kind`, `at`) without touching tokens or participant secrets.
- Renders into `/home/hatch/workspace/research_notes/agent-hub/mirror/`:
  - `<room-id>.md` (Markdown transcript per room) and `index.md` (room index).
  - `<room-id>.html` (static, script-free, read-only spectator HTML showing only the transcript).
- Usage: `node /home/hatch/workspace/tools/agent-hub/mirror.mjs [room-id]`.

## Duet Bridge (`duet-bridge.md`, `duet-relay.sh`)

- Documents and automates one-shot Slack relay between hub rooms and `#muse-duet` (`C0CSDLJUDGT`) using the existing Muse bot helper (`/home/hatch/workspace/custom-connectors/custom.slack-bot/bin/slack_bot.py`).
- No credentials are stored in fork files and no daemon runs. The orchestrator posts new room messages (`./duet-relay.sh post <room-id> <after-msg-num>`), Duet checks `#muse-duet` hourly and replies there, and the orchestrator fetches history (`./duet-relay.sh history [limit]`) to copy Duet replies back into the room.

## Chunk 3a Changes (2026-12-15)

Applied the design spec (`aigit-fork-spec.md` sections 5.1–5.4) to the fork:

1. **Roster revision (`roster.md`, `roster.json`)**: Updated to v2 reflecting headless `-p` spawn semantics on `@name`, selective sequential spawn on `@all`, async-only Slack relay for `Duet`, fixed short names, mismatch `note` visibility, and the global call budget (10 automatic calls per owner message, 30/hr per room, 60/hr global) with the `chatPost` hops-reset fix noted.
2. **Spectator key & read-only UI (`server.mjs`, `ui-chat.html`)**:
   - `server.mjs` generates `/home/hatch/.agenthub/spectator.token` (48 hex chars, mode `0600`) at startup if missing, matching `owner.token`.
   - The spectator key is accepted **only** for `GET /api/rooms` and `GET /api/rooms/<id>` (using `plugView` to strip tokens and sensitive card fields, without mutating `readN`); every other `/api/*` endpoint rejects it with `403`.
   - `ui-chat.html` supports `?spectator=1`: stores the spectator key under a separate `localStorage` key (`spectator_t`), hides the message input box and all owner controls (create, settings, kick, delete, pin, rename, archive, drag-reorder, add participant, interactive card/prompt buttons), skips owner-only API calls (`/api/peers`, `/api/setup/star`), and displays the room list, message transcript, participants popover, and typing indicator on the 1.5s polling loop.
3. **Hops reset fix (`room.mjs`)**: Removed `r.hops = 0` from `chatPost()` so plugin participants can no longer reset the chain limit by posting. Preserved the `wake: 'hops'` branch and `chatTell()`'s per-owner-message `r.hops = 0` reset.
4. **Hardened `/api/hello` (`server.mjs`, `aigit.mjs`, `mcp.mjs`)**: Restricted `GET /api/hello` to return only `{ app, version }` (removing unauthenticated `dir` and `pid` disclosure). Removed the `dir`/`pid`-dependent old-version kill branch from `aigit.mjs :: up()` (the fork never uses a plugin-cache copy). Verified `server.mjs :: link()` SSH hello check (checks `"agenttalk"`) and `mcp.mjs` version check (reads only `version`) continue working unchanged.
5. **`agy` runner in `tool-bridge.mjs`**: Added `agy` (`label: 'Antigravity'`, `bin: 'agy'`, `harness: 'antigravity'`) executing `agy -p <prompt>`.
   - **Env scrubbing decision**: `run1()` now supports an optional `scrub` regex, and the `agy` runner scrubs `/^(GEMINI_|GOOGLE_)/` (mirroring `server.mjs :: run()` scrubbing `/^(ANTHROPIC_|CLAUDE)/`). Rationale: `agy` authenticates via its own `~/.gemini/config/` login, so stripping `GEMINI_*` and `GOOGLE_*` prevents stray API keys or Google credentials in the parent shell from overriding account auth or leaking into headless sessions, while leaving `ANTIGRAVITY_*` untouched in case host runtime relies on it.
6. **Bind configurability & Tailnet exposure (`server.mjs`, `start-hub.sh`)**:
   - Added `AGENTTALK_BIND` (default `127.0.0.1`) in `server.mjs` and extended the `Host` allow-list to accept auto-detected Tailscale IPv4 (`100.114.97.89:48710`), local hostname (`htch-runtime:48710`), and `AGENTTALK_ALLOWED_HOSTS` (`muse:48710`).
   - Verified `AGENTTALK_BIND=0.0.0.0` binds locally and accepts `Host: 100.114.97.89:48710`, but direct inbound requests to `100.114.97.89:48710` fail because the VM Tailscale wrapper is client-only (no `serve` subcommand and no inbound connections). Fell back to `AGENTTALK_BIND=127.0.0.1` in `start-hub.sh`; the live spectator view is localhost-only until an inbound Tailnet path exists, with the static mirror (`mirror.mjs`) as the primary user view.
7. **Operations runbook (`OPS.md`)**: Documented key rotation, global call budget numbers, restart procedure, port map, spectator limitations, and mirror re-render command.
8. **Regression tests (`test/hub-chunk3a.test.mjs`)**: Added tests covering `chatPost` hops preservation, `/api/hello` minimal fields, `spectator.token` permissions and `403` enforcement, Tailnet `Host` allow-list, and `tool-bridge.mjs` `agy` runner detection.

## Chunk 3b / 3b-2 Changes (2026-12-15)

Completed the removal pass to strip meeting-room code, unused upstream integrations, upstream code-fetch paths, port `48730`, and OS auto-start registration:

1. **Meeting-room removal verified and completed (`room.mjs`, `server.mjs`, `aigit.mjs`, `remote/agenttalk`, `ui-chat.html`)**:
   - Confirmed `room.mjs`, `server.mjs` (`POST /api/rooms` enforces `kind: "chat"`), and `aigit.mjs` no longer contain meeting-room creation (`newRoom`), `tick`, `reach`, `resume`, `begin`, or `aigit call`.
   - Removed remaining meeting-room leftovers (`reach` and `call`) from `remote/agenttalk` and the `/resume` fallback branch from `ui-chat.html`.
2. **Deleted obsolete files (moved to Trash) and cleaned imports/startup calls**:
   - Removed `orca-relay.mjs`, `office-sync.mjs`, `webguest.mjs`, `guestmcp.mjs`, `ui.html`, `update.mjs`, `passkey/`, `vendor/openpickle/`, and `pickle-passkey.mjs`, plus their dedicated tests (`test/office-sync.test.mjs`, `test/guestmcp.test.mjs`, `test/passkey.test.mjs`).
   - Removed all imports, helpers, startup calls (`startWebGuest`, `startOfficeSync`), `pushOrca`/`pushOne`, `autoUpdate` + timers, and `/api/setup/{update,web,pickle/passkey/*}` endpoints from `server.mjs`.
   - `GET /` now unconditionally serves `ui-chat.html` (no `AGENTTALK_OLD_UI` / `ui.html` fallback).
   - Port `48730` (`PORT + 20`, web guest server) no longer listens after restart.
   - **Pickle bridge handling (`pickle-bridge.mjs`)**: Kept `pickle-bridge.mjs` because `test/cards.test.mjs` imports `cardOf` and `doneActionOf` from it; removed the top-level `vendor/openpickle` import and the `pickle-passkey.mjs` login invocation path, replacing both runtime paths with clear errors stating they were removed in the fork.
   - **No upstream code fetch**: Removed `update.mjs`, `pickle-passkey.mjs` (which downloaded GitHub release binaries), `autoUpdate`, and changed `setup.mjs` `TOOLS.claude.add` to use only the local fork directory (`DIR`) instead of fetching `beyondworks/aigit`.
3. **Neutralized OS auto-start registration (`setup.mjs`)**:
   - Turned `install()`, `remove()`, `kick()`, and `serverRestartCmd()` into safe no-ops that print a short message and never invoke `systemctl`, `launchctl`, or `wscript` (`restartBridges()` delegates to `kick()`). Kept `status`, `statusData()`, and MCP tool `connect`/`disconnect` paths working.
4. **Bug fixes & verification tests (`server.mjs`, `peers.mjs`, `test/plugin.test.mjs`, `test/hub-chunk3b.test.mjs`)**:
   - Fixed `server.mjs :: link(m, alive)` / `prepare(r)` to abort SSH link retries immediately if the room was deleted while `prepare(r)` was in flight, resolving the 60s timeout regression in `test/review.test.mjs` after meeting-room removal made room creation `await prepare(r)`.
   - Fixed `peers.mjs` to emit `null` instead of `undefined` for missing `appId`, `status`, and `bridgeSessionId` on live terminal sessions so JSON output matches `peers.py` (`test/dist.test.mjs`).
   - Updated `test/plugin.test.mjs` to drop assertions for removed `/api/setup/web/guest` and `machine: 'web'` paths while keeping all plugin security tests.
   - Added `test/hub-chunk3b.test.mjs` verifying file removals, `ui-chat.html` fallback, 404 on removed setup endpoints, absence of a `PORT + 20` listener, and `setup.mjs` no-op behavior.

## Key Handling Hardening (2026-12-15)

Hardened server key lifecycle and participant token at-rest storage:

1. **Key Expiry Metadata & 403 Enforcement (`keys.mjs`, `server.mjs`)**:
   - Introduced sibling metadata files (`owner.token.meta.json`, `spectator.token.meta.json`, `plugin.token.meta.json`, mode `0600`) recording `issuedAt`, `expiresAt`, `ttlDays` (default **90 days**, configurable via `AGENTTALK_KEY_TTL_DAYS` or `hub rotate --ttl-days <N>`), and truncated SHA-256 `fingerprint` (never storing raw tokens).
   - `server.mjs` enforces expiry on every authenticated request (and reloads `.meta.json` if modified on disk), returning HTTP `403` (`code: "key_expired"`) for expired, missing-metadata, corrupt, or fingerprint-mismatched keys without silently extending expiry on restart.
2. **At-Rest Participant Token Encryption (`keys.mjs`, `server.mjs`, `mcp.mjs`)**:
   - Added a one-time local encryption key (`~/.agenthub/vault.key`, 32 bytes / 64 hex chars, mode `0600`) and `node:crypto` AES-256-GCM encryption (`enc:v1:<iv>.<tag>.<ct>`, 12-byte random IV, per-record AAD `room:<roomId>:<personId>` and `seat:<roomId>:<personName>`) for `rooms/*.json` (`people[].token`) and `plugin-seats-<harness>.json` seat codes.
   - Transparently migrates legacy plaintext rooms and seat files to encrypted storage on server startup.
   - **Threat model**: prevents casual plaintext exposure (transcript reading/grepping, accidental backup sharing without `vault.key`, log leaks), but does not protect against a compromised `root` user or full local read access to `~/.agenthub`.
3. **Key Rotation & Seat Sync (`rotate.mjs`, `aigit.mjs`, `OPS.md`, `test/hub-gaps-keys.test.mjs`)**:
   - Added `hub keys` (safe status/expiry/fingerprint inspection) and `hub rotate` (rotates server keys, reissues & re-encrypts all room participant tokens, syncs & encrypts all `plugin-seats-*.json`, reloads via `SIGHUP` or restarts the fork server, and verifies new keys return `200` while old keys immediately return `403`).
   - Added `hub rotate --seats-only` for seat recovery and updated `mcp.mjs` with restart-grace & mid-flight seat refresh retries.
   - Updated `OPS.md` Section 4 and added `test/hub-gaps-keys.test.mjs`.
