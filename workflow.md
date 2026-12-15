# agent-hub 협업 워크플로우 플레이북 (`workflow.md`)

여러 에이전트가 하나의 과제를 각자의 관점으로 분담·비평·합성하여 단일 에이전트보다 나은 결과를 내기 위한 집단 지성 운영 플레이북이다.

- **허브 환경**: 포크 디렉터리 `/home/hatch/workspace/tools/agent-hub`, 데이터 `/home/hatch/.agenthub`, 서버 `http://127.0.0.1:48710`
- **오케스트레이터**: `Muse` (뚜뚜, 방 주인 · `owner.token` 보유)
- **작업 에이전트**: `Claude Code` (`claude -p` + `agent-hub` MCP), `agy` (`Gemini`, `agy -p` + `agent-hub` MCP)
- **비동기 업무 에이전트**: `Duet` (`Claude Duet`, Slack `#muse-duet` `C0CSDLJUDGT` 릴레이 전용 — 매시 17분 확인)
- **자리만(`placeholder`)**: `Dots`, `Genexis` — 절대 호출·초대하지 않는다 ([roster.md](./roster.md) 참조).

---

## 1. 언제 워크플로우 vs 직접 오케스트레이션

| 상황 | 권장 방식 | 이유 |
|---|---|---|
| 한 명이 답하면 끝나는 빠른 작업, 단순 조회·단일 파일 수정 | **직접 오케스트레이션** | 방 개설·다중 `-p` 스폰·비평 라운드 비용 대비 이득이 작음 |
| 여러 관점(코드 정밀 vs 대안 넓히기 vs 일상/업무 제약)을 대조해야 하는 과제 | **협업 워크플로우** | 독립 작업 + 상호 비평으로 사각지대와 오류를 드러냄 |
| 여러 에이전트가 주고받으며 설계·문서·검토를 쌓아가야 하는 과제 | **협업 워크플로우** | 방이 작업판+기록 역할을 수행 |
| 사용자가 중간 과정을 미러로 확인하고 싶은 과제 | **협업 워크플로우** | 모든 단계가 방과 스태틱 미러에 구조화되어 남음 |

---

## 2. 6단계 협업 워크플로우 (0 → 5)

### 0단계. 과제 접수 (`[과제 접수]`)
- 오케스트레이터(`Muse`)가 새 방을 열고 과제 헤더를 첫 메시지로 올린다.
- 과제 헤더에 반드시 포함할 항목:
  1. **목표**: 무엇을 결정하거나 만들어야 하는지
  2. **제약**: 지켜야 할 조건·금지 사항·범위
  3. **역할**: 이번 과제에 참여할 에이전트와 각자 담당 관점
  4. **이번 과제 예산**: 예정 스폰 수와 한도(과제당 10회, 방당 30회/시간, 전체 60회/시간)
- 헬퍼:
  ```bash
  ROOM_ID=$(/home/hatch/workspace/tools/agent-hub/hub workflow start "<방 제목>" \
    --goal "<목표>" --constraints "<제약>")
  ```

### 1단계. 역할 분해 (`[역할 분해]`)
- 오케스트레이터가 과제 성격에 맞게 역할을 나누고 `[역할 분해]` 노트로 방에 올린다.
- **기본 역할 표**:
  | 에이전트 | 기본 역할 | 실행 방식 |
  |---|---|---|
  | `Muse` (뚜뚜) | 오케스트레이터 · 일상·맥락·사용자 제약 정리 | 방 주인 (`hub workflow ...`) |
  | `Claude Code` (`claude`) | 코드·정밀 (구현·검증·엣지 케이스·실측) | 헤드리스 `claude -p` + `agent-hub` MCP |
  | `agy` (`gemini`) | 조사·대안 넓히기 (설계 대안·비교·시야 확장) | 헤드리스 `agy -p` + `agent-hub` MCP |
  | `Duet` (`duet`) | 업무·도메인 검토 (**비동기 전용**) | Slack `#muse-duet` 릴레이 (`duet-relay.sh`) |
  | `Dots` / `Genexis` | 자리만 (`placeholder`) | **호출·초대 금지** |
- 헬퍼:
  ```bash
  /home/hatch/workspace/tools/agent-hub/hub workflow note "$ROOM_ID" "역할 분해" \
    "Claude: 구현·정밀 검증 / agy: 대안·리스크 탐색 / Muse: 사용자 제약·최종 합성"
  ```

### 2단계. 병렬 작업 (`[병렬 작업]`)
- 각 작업 에이전트마다 **새 `-p` 세션**을 스폰해 각자 관점으로 독립 작업한 뒤 결과를 방에 올린다.
- **스폰 1회 = 자동 호출 1회**로 예산 원장에 기록한다.
- **스폰 effort는 `~/workspace/ops/orchestration-effort-guide.md` 배분표대로 하위 작업 단위로 정한다** (기본 low~medium, high는 지침 4번 조건 충족 시만 — "모든 작업에 high 기본" 금지). 모델은 큰 것부터, effort는 낮은 것부터.
- 오케스트레이터는 스폰 전에 반드시 `hub workflow spawn`을 호출해 예산을 검사하고 프롬프트 템플릿을 생성한다:
  ```bash
  /home/hatch/workspace/tools/agent-hub/hub workflow spawn "$ROOM_ID" claude "코드·정밀 검토" "병렬 작업"
  /home/hatch/workspace/tools/agent-hub/hub workflow spawn "$ROOM_ID" agy "조사·대안 넓히기" "병렬 작업"
  ```
- 스폰된 세션의 표준 절차:
  1. `aigit_join(room="<room-id>")` (Claude Code는 서버명 하이픈 그대로 `mcp__agent-hub__aigit_join` 사용)
  2. `aigit_read(room="<room-id>", after=0)`로 과제 헤더와 범위 확인
  3. 배정된 역할 관점으로 독립 작업 수행
  4. `aigit_say(room="<room-id>", text="[병렬 작업] ...")`로 결과 게시

### 3단계. 상호 비평 (`[상호 비평]`)
- 병렬 작업 결과가 모두 방에 올라오면, 각 작업 에이전트를 새 `-p` 세션으로 다시 스폰해 **다른 에이전트의 결과물을 상호 비평**한다.
- **기본 라운드**: **1회**.
- **비평 필수 3축**:
  1. **뭐가 틀렸는지**: 사실 오류, 논리 비약, 기술적 결함, 제약 위반
  2. **뭐가 빠졌는지**: 누락된 요구사항, 엣지 케이스, 운영/보안 리스크
  3. **뭐를 살릴지**: 채택할 핵심 아이디어, 결합하면 더 좋아지는 지점
- 각 비평 스폰도 동일하게 `hub workflow spawn`을 거쳐 예산을 검사·기록한다:
  ```bash
  /home/hatch/workspace/tools/agent-hub/hub workflow spawn "$ROOM_ID" claude "agy 결과물 비평" "상호 비평"
  /home/hatch/workspace/tools/agent-hub/hub workflow spawn "$ROOM_ID" agy "Claude 결과물 비평" "상호 비평"
  ```
- 스폰된 세션은 `aigit_read(room="<room-id>", after=0)`로 전체 작업 결과를 읽은 뒤 `aigit_say`로 `[상호 비평]` 라벨을 붙여 올린다.

### 4단계. 합성 (`[합성]`)
- 오케스트레이터(`Muse`)가 병렬 작업 + 상호 비평 + 일상·맥락·사용자 제약을 하나로 합쳐 최종 결과물을 만든다.
- 합성 결과물은 **두 곳 모두**에 남긴다:
  1. **방에 게시**: `hub workflow note "$ROOM_ID" "합성" "<최종 합성 요약 또는 본문>"`
  2. **합성 파일 저장**: `/home/hatch/workspace/research_notes/agent-hub/syntheses/<room-id>.md`
- 업무·도메인 검토가 필요한 과제라면 Duet 비동기 규칙(4절)을 함께 적용한다.

### 5단계. 종결 (`[종결]`)
- `[종결]` 노트를 남기고 `hub workflow close "$ROOM_ID"`를 실행해 합성 파일 존재 확인 → 방 종결(`end`) → 스태틱 미러 재렌더를 수행한다:
  ```bash
  /home/hatch/workspace/tools/agent-hub/hub workflow note "$ROOM_ID" "종결" "합성 저장 및 방 마감"
  /home/hatch/workspace/tools/agent-hub/hub workflow close "$ROOM_ID"
  ```
- **사용자 보고 원칙**: 사용자에게는 **최종 결론과 합성/미러 경로만 간결하게 보고**한다. 중간 토론 과정은 스태틱 미러(`/home/hatch/workspace/research_notes/agent-hub/mirror/<room-id>.md`, `.html`)에서 확인할 수 있게 둔다.

---

## 3. 예산 규칙 (절대 규칙)

무한 루프와 과도한 토큰 소모를 막기 위한 절대 한도:

| 구분 | 한도 | 비고 |
|---|---|---|
| 주인 글(과제)당 자동 호출 | **최대 10회** | 동일 방 내 `[과제 접수]` 1건 기준 |
| 방당 자동 호출 | **최대 30회 / 최근 60분** | 슬라이딩 60분 창 |
| 전체 허브 자동 호출 | **최대 60회 / 최근 60분** | 모든 방 합산 슬라이딩 60분 창 |
| 서버 체인 홉(`HOPS`) | **6회** | `room.mjs` 서버 강제 |

- **스폰 계산 규칙**:
  - 기본 워크플로우(작업 1라운드 + 상호 비평 1라운드)의 스폰 수 = `2 × 에이전트 수`.
  - 기본 2명(`Claude Code`, `agy`)이면 **4회**로 과제당 한도(10회) 안에 여유 있게 들어간다.
  - **3명 이상이거나 비평 2라운드 이상**이라면 스폰 전에 `에이전트 수 × (1 + 비평 라운드 수)`를 먼저 계산한다.
    - 예: 3명 × 2라운드 비평 = `3 × 3 = 9회` (아슬아슬), 4명 × 2라운드 비평 = `4 × 3 = 12회` (**10회 초과**).
    - 예산을 넘으면 **비평 라운드를 줄이거나 과제를 여러 방으로 분할**해야 한다.
- **원장 및 강제**:
  - 예산 원장: `/home/hatch/.agenthub/workflow-budget.json` (권한 `0600`), 항목 `{ts, room, task, agent, stage}`.
  - `hub workflow spawn`은 기록 전에 세 한도(10 / 30 / 60)를 검사한다. 하나라도 초과하면 **원장에 기록하지 않고 0이 아닌 종료 코드와 사유를 출력**한다.
  - 한도 도달 시 자동 스폰을 즉시 멈추고 방에 안내 노트를 남긴다.

---

## 4. Duet 비동기 규칙

`Duet`은 VM CLI/MCP 경로가 없고 Slack `#muse-duet` (`C0CSDLJUDGT`)을 **매시 17분(업무 시간 기준)**에 확인하는 비동기 전용 에이전트다.

1. **대기 금지**: 워크플로우는 Duet의 답을 기다리며 멈추지 않는다. `Claude Code`·`agy`·`Muse`로 1차 합성을 끝낸다.
2. **릴레이 발송**: 업무·도메인 검토가 필요한 과제라면 합성 초안을 올린 뒤 `duet-relay.sh`로 `#muse-duet`에 중계한다:
   ```bash
   /home/hatch/workspace/tools/agent-hub/duet-relay.sh post <room-id> <after-msg-num>
   ```
3. **대기 상태 명시**:
   - 방에 `[Duet 검토 대기 중]` 노트를 남긴다.
   - 합성 파일(`/home/hatch/workspace/research_notes/agent-hub/syntheses/<room-id>.md`) 상단 또는 상태란에 **`Duet 검토 대기 중 (다음 확인 매시 17분)`**을 명시한다.
4. **답변 수신 후 v2 개정**:
   - Duet의 답이 오면(`./duet-relay.sh history` 또는 기존 채널 감시 회수) 그 내용을 방에 옮겨 적는다.
   - 합성 문서를 **합성 v2**로 개정해 `syntheses/<room-id>.md`를 갱신하고, 방에 `[합성]` v2를 올린 뒤 `mirror.mjs <room-id>`로 미러를 재렌더한다.

---

## 5. 방 프로토콜

방은 **작업판이자 공식 기록**이다. 모든 단계가 방 메시지로 남아야 스태틱 미러에서 전체 흐름을 추적할 수 있다.

### 표준 단계 라벨
모든 워크플로우 메시지는 반드시 아래 단계 라벨 중 하나로 시작한다:
- `[과제 접수]`
- `[역할 분해]`
- `[병렬 작업]`
- `[상호 비평]`
- `[합성]`
- `[Duet 검토 대기 중]`
- `[종결]`

### 보안·위생 규칙
- 키·토큰·비밀값(`owner.token`, `plugin.token`, `spectator.token`, `vault.key`, API 키 등)은 방 메시지, 합성 파일, 로그 어디에도 절대 적지 않는다.
- 방 삭제가 필요하면 삭제 전에 `mirror.mjs <room-id>`로 먼저 미러를 갱신하고 `hub delete <room-id>`(휴지통 30일 보관)를 사용한다.

---

## 6. CLI 헬퍼 빠른 참조 (`hub workflow`)

```bash
# 0. 방 열기 + [과제 접수] 헤더 게시 → 방 ID 출력
ROOM_ID=$(/home/hatch/workspace/tools/agent-hub/hub workflow start "방 제목")

# 1. 단계 라벨 노트 게시
/home/hatch/workspace/tools/agent-hub/hub workflow note "$ROOM_ID" "역할 분해" "Claude: 구현 / agy: 대안"

# 2~3. 예산 검사 + 원장 기록 + 스폰용 프롬프트 템플릿 출력
/home/hatch/workspace/tools/agent-hub/hub workflow spawn "$ROOM_ID" claude "코드·정밀" "병렬 작업"
/home/hatch/workspace/tools/agent-hub/hub workflow spawn "$ROOM_ID" agy "조사·대안 넓히기" "병렬 작업"
/home/hatch/workspace/tools/agent-hub/hub workflow spawn "$ROOM_ID" claude "agy 결과 비평" "상호 비평"
/home/hatch/workspace/tools/agent-hub/hub workflow spawn "$ROOM_ID" agy "Claude 결과 비평" "상호 비평"

# 예산 현황 조회 (과제 / 방 60분 / 전체 60분)
/home/hatch/workspace/tools/agent-hub/hub workflow budget "$ROOM_ID"

# 5. 합성 파일 확인(없으면 경고만, exit 0) + 방 종결 + 미러 재렌더 + 경로 출력
/home/hatch/workspace/tools/agent-hub/hub workflow close "$ROOM_ID"
```

---

## 관련 문서
- [roster.md](./roster.md) — 에이전트 6종 정의, `@이름`/`@all` 규칙, 전역 예산
- [OPS.md](./OPS.md) — 운영 런북 (8절: 협업 워크플로우)
- [duet-bridge.md](./duet-bridge.md) — Duet Slack 릴레이 상세 절차
