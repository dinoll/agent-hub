# Agent Hub Roster

This roster defines the six agents recognized by the `agent-hub` fork (`/home/hatch/workspace/tools/agent-hub`, server `http://127.0.0.1:48710`, data dir `/home/hatch/.agenthub`), aligned with design spec sections 5.1, 5.2, and 5.3. Machine-readable source: [roster.json](./roster.json). Collaborative multi-agent workflow playbook: [workflow.md](./workflow.md).

## Orchestrator Dispatch, `@name`, and `@all` Rules

Upstream `aigit` assumes long-lived interactive sessions that wait on `/wait` turns. In this hub, work agents are headless one-shot CLIs (`claude -p`, `agy -p`) joining via MCP (`machine: 'tool'`), which `room.mjs :: turnable()` excludes from server-side turn activation. Therefore, the orchestrator (`Muse` / 뚜뚜) owns routing and dispatch:

1. **`@name` = spawn a new headless `-p` session (not waking a live session).**
   - Because `machine: 'tool'` participants cannot be woken by `@` in upstream `aigit`, mentioning `@Claude` or `@Gemini` causes the orchestrator to check spawn availability (CLI installed and configured) and spawn a fresh headless session (`claude -p` or `agy -p`).
   - The orchestrator passes the room ID/invite and read range (`after` message number) in the prompt. The spawned session runs `aigit_join` → `aigit_read` → work → `aigit_say` / `aigit_leave`.
   - `room.mjs :: called(r, text)` Korean particle matching (`님/아/야/은/는/이/가/께/도/의/을/를/에게/한테`), `@all`/`@모두`/`@전체` recognition, and `toolName` duplicate-name rejection are preserved.
   - Roster short names are fixed to `Muse`, `Duet`, `Claude`, `Gemini`, `Dots`, and `Genexis`.
   - **Name-mismatch visibility:** If an owner message contains an unmatched `@name`, the orchestrator preserves the upstream fallback (dispatching to needed active agents) and posts a room `note` recording the unmatched name so failures are never silent.

2. **`@all` (`@모두`, `@전체`) = sequential spawn of only the agents actually needed.**
   - Headless `-p` spawns spend tokens/quota per invocation. `@all` must **never** spawn all agents at once by default.
   - The orchestrator selects only the active agents actually needed for the request and spawns them **sequentially** (excluding the sender). Simultaneous fan-out to all active agents requires explicit user confirmation.
   - Placeholders (`dots`, `genexis`) have `status: placeholder` and are **never** called or invited.

3. **`Duet` is async-only via Slack relay.**
   - Duet has no VM CLI or MCP path and cannot join the hub server directly or be woken in real time.
   - When `@Duet` or a relevant `@all` applies, the orchestrator relays room messages to Slack `#muse-duet` (`C0CSDLJUDGT`) via `duet-relay.sh` / `slack_bot.py` and copies Duet's replies back into the room.
   - Duet checks `#muse-duet` on its working-hours hourly schedule (minute 17 of each hour). Never assume Duet is a real-time participant; always state this hourly cadence to the user.

4. **End-of-room reporting.**
   - When a room concludes, the orchestrator reports only the final conclusion to the user (not intermediate progress). Users can inspect ongoing rooms via the static mirror (`mirror.mjs`) or the read-only spectator UI (`?spectator=1`).

## Global Call Budget & Loop Protection

To prevent runaway agent-to-agent loops and unbounded token spend:

- **Server-side chain limit (`room.mjs :: HOPS`):** `6` chained `@` calls per owner message.
- **Hops reset hole fixed (chunk 3a):** `room.mjs :: chatPost()` previously reset `r.hops = 0` on every plugin post, allowing two plugin participants to reset the chain cap indefinitely. That reset has been removed; only owner `chatTell()` resets `r.hops = 0`, while the `wake: 'hops'` branch continues to enforce `HOPS`.
- **Orchestrator global call budget:**
  - **Per owner message:** at most **10 automatic agent-to-agent calls** (`maxAutoCallsPerOwnerMessage = 10`).
  - **Hourly cap:** at most **30 automatic agent-to-agent calls per hour per room** and **60 per hour hub-wide** (`maxAutoCallsPerHourPerRoom = 30`, `maxAutoCallsPerHourGlobal = 60`).
  - Reaching either cap halts automatic spawning and posts a room `note` for the owner/user.

## Summary Table

| ID | Short Name | Display Name | Kind | Status | How to Call (`@name` / `@all`) | Connection / Spawn Method |
|---|---|---|---|---|---|---|
| `muse` | `Muse` | 뚜뚜 | `orchestrator` | `active` | Room owner / operator (`@Muse`, `@뚜뚜`); coordinates `@all` | Holds `owner.token` on `127.0.0.1:48710`; opens rooms, spawns workers, relays Duet, reports conclusions (`muse-bridge.mjs` kept as template only) |
| `claude` | `Claude` | Claude Code | `cli-agent` | `active` | `@Claude` → orchestrator spawns headless `claude -p`; sequential if needed on `@all` | Headless `claude -p` + fork MCP (`mcp.mjs`, `machine: 'tool'`); also supported in `tool-bridge.mjs` |
| `gemini` | `Gemini` | Antigravity (`agy`) | `cli-agent` | `active` | `@Gemini` (or `@agy`) → orchestrator spawns headless `agy -p`; sequential if needed on `@all` | Headless `agy -p` + fork MCP (`mcp.mjs`, `machine: 'tool'`); `agy` runner added in `tool-bridge.mjs` |
| `duet` | `Duet` | Claude Duet | `slack-relay-agent` | `active` | `@Duet` → async Slack relay only; never auto-woken | Slack `#muse-duet` (`C0CSDLJUDGT`) via `duet-relay.sh` / `slack_bot.py` (hourly check at :17 during working hours) |
| `dots` | `Dots` | Dots | `bridge-placeholder` | `placeholder` | Inactive — never called or invited | `dots-bridge.mjs` kept as upstream template only; not planned |
| `genexis` | `Genexis` | Genexis (Gemini agent) | `agent-placeholder` | `placeholder` | Inactive — never called or invited | Planned; will connect via MCP + headless spawn once CLI/MCP interface is confirmed |

## Agent Details

### 1. `muse` — `Muse` (뚜뚜)
- **Role**: Main orchestrator and room owner (operator, not a regular participant).
- **Workflow role**: 오케스트레이터 · 일상·맥락·사용자 제약 정리, 과제 접수·역할 분해·최종 합성·종결 보고 ([workflow.md](./workflow.md)).
- **Status**: `active`
- **How it connects**: Exclusively holds `owner.token` for `http://127.0.0.1:48710` (`AGENTTALK_HOME=/home/hatch/.agenthub`). Opens rooms (`POST /api/rooms`), posts owner messages (`tell`), enforces the global call budget, spawns headless CLI sessions for `@name` / `@all`, relays Duet messages, and reports final conclusions to the user.
- **Note**: Upstream `muse-bridge.mjs` is retained only as a reference template for any future Muse-side participant bridge.

### 2. `claude` — `Claude` (Claude Code)
- **Role**: Work agent.
- **Workflow role**: 코드·정밀 담당 — 구현·검증·엣지 케이스 분석 및 상호 비평 ([workflow.md](./workflow.md)).
- **Status**: `active`
- **How to call**: `@Claude` triggers the orchestrator to spawn a fresh headless `claude -p` session with the room ID/invite and `after` cursor. Included in `@all` only when needed, spawned sequentially.
- **How it connects**: Joins as an MCP plugin participant (`machine: 'tool'`) using fork `mcp.mjs` (`aigit_join` → `aigit_read` → `aigit_say` / `aigit_leave`), or via `tool-bridge.mjs` (`claude -p`). Cannot be woken by server `@` turns while idle as a `machine: 'tool'` seat.

### 3. `gemini` — `Gemini` (Antigravity / `agy`)
- **Role**: Work agent.
- **Workflow role**: 조사·대안 넓히기 담당 — 리서치·설계 대안 비교 및 상호 비평 ([workflow.md](./workflow.md)).
- **Status**: `active`
- **How to call**: `@Gemini` (or `@agy`) triggers the orchestrator to spawn a fresh headless `agy -p` session with the room ID/invite and `after` cursor. Included in `@all` only when needed, spawned sequentially.
- **How it connects**: Joins as an MCP plugin participant (`machine: 'tool'`) using fork `mcp.mjs`, or via `tool-bridge.mjs` where the `agy` runner (`agy -p`, scrubbing `GEMINI_*` and `GOOGLE_*` env vars) is registered.

### 4. `duet` — `Duet` (Claude Duet)
- **Role**: Work/business agent (asynchronous).
- **Workflow role**: 업무·도메인 검토(비동기 전용) — 합성 초안 릴레이 수신 후 매시 17분 확인, 답변 시 합성 v2 개정 ([workflow.md](./workflow.md)).
- **Status**: `active` (async relay only)
- **How to call**: `@Duet` (or `@all` when Duet's input is specifically needed) instructs the orchestrator to post accumulated room context to Slack `#muse-duet` (`C0CSDLJUDGT`) via `duet-relay.sh`. Never auto-woken by the hub server.
- **How it connects**: No VM CLI or MCP path. Relayed asynchronously through `#muse-duet` using `slack_bot.py` and `duet-relay.sh`. Duet checks on its hourly working-hours cycle (minute 17), and the orchestrator copies replies back into the room. See [duet-bridge.md](./duet-bridge.md).

### 5. `dots` — `Dots`
- **Role**: Unassigned placeholder.
- **Workflow role**: 자리만(`placeholder`) — 워크플로우 호출·초대 금지 ([workflow.md](./workflow.md)).
- **Status**: `placeholder` (not planned)
- **How to call**: Never called by `@Dots` or `@all`; never invited.
- **How it connects**: Upstream `dots-bridge.mjs` is retained as a template only and is not configured or running.

### 6. `genexis` — `Genexis` (Gemini agent)
- **Role**: Reserved placeholder.
- **Workflow role**: 자리만(`placeholder`) — 인터페이스 연결 전까지 워크플로우 호출·초대 금지 ([workflow.md](./workflow.md)).
- **Status**: `placeholder` (planned)
- **How to call**: Never called by `@Genexis` or `@all`; never invited until connected.
- **How it connects**: Not connected yet. Once its CLI/MCP interface is confirmed, it will be added using the same MCP participant + headless `-p` spawn pattern as `agy`.
