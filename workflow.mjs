#!/usr/bin/env node
// Collaborative multi-agent workflow helper for agent-hub (`hub workflow ...`).
// Implements room kickoff, stage-labeled notes, budget-enforced spawn prompt
// generation (ledger at ~/.agenthub/workflow-budget.json, mode 0600),
// budget inspection, and close (synthesis check + end + mirror re-render).
//
// Security invariant: never log, print, or write raw token values anywhere.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { atomicWrite0600 } from './keys.mjs'

export const DIR = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_HOME = '/home/hatch/.agenthub'
export const DEFAULT_PORT = 48710
export const DEFAULT_SYNTHESES_DIR = '/home/hatch/workspace/research_notes/agent-hub/syntheses'
export const DEFAULT_MIRROR_DIR = '/home/hatch/workspace/research_notes/agent-hub/mirror'

export const ROOM_ID_RE = /^[a-zA-Z0-9_-]+$/

export const BUDGET_LIMITS = Object.freeze({
  perTask: 10,
  perRoomHour: 30,
  globalHour: 60,
  windowMs: 60 * 60 * 1000,
})

export const BUDGET_LOCK_DEFAULTS = Object.freeze({
  timeoutMs: 10_000,
  staleMs: 15_000,
  retryMinMs: 5,
  retryMaxMs: 50,
})

export const STAGE_LABELS = Object.freeze([
  '과제 접수',
  '역할 분해',
  '병렬 작업',
  '상호 비평',
  '합성',
  'Duet 검토 대기 중',
  '종결',
])

export const DEFAULT_SPAWN_STAGE = '병렬 작업'

const AGENT_PROFILES = {
  claude: {
    id: 'claude',
    displayName: 'Claude Code',
    spawnCmd: 'claude -p',
    defaultRole: '코드·정밀',
    mcpPrefix: 'mcp__agent-hub__',
    mcpNote: 'Claude Code MCP 도구 이름은 하이픈 그대로 `mcp__agent-hub__aigit_join`, `mcp__agent-hub__aigit_read`, `mcp__agent-hub__aigit_say`를 사용하세요(언더스코어 금지).',
  },
  gemini: {
    id: 'gemini',
    displayName: 'Antigravity (agy)',
    spawnCmd: 'agy -p',
    defaultRole: '조사·대안 넓히기',
    mcpPrefix: '',
    mcpNote: '`agent-hub` MCP 서버의 `aigit_join`, `aigit_read`, `aigit_say` 도구를 사용하세요.',
  },
}

const PLACEHOLDER_AGENTS = new Set(['dots', 'genexis'])

export function budgetLedgerPath(home = DEFAULT_HOME) {
  return path.join(home, 'workflow-budget.json')
}

export function budgetLedgerLockPath(home = DEFAULT_HOME) {
  return `${budgetLedgerPath(home)}.lock`
}

const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms) {
  if (ms <= 0) return
  Atomics.wait(SLEEP_ARR, 0, 0, Math.ceil(ms))
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
  } catch (e) {
    if (e?.code === 'EPERM') return true
    return false
  }
  // Treat zombie ('Z') processes as exited.
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const rp = stat.lastIndexOf(')')
    if (rp >= 0 && stat.slice(rp + 2, rp + 3) === 'Z') return false
  } catch {}
  return true
}

function inspectLockFile(lockPath, staleMs, now = Date.now()) {
  let st
  try {
    st = fs.lstatSync(lockPath)
  } catch (e) {
    if (e?.code === 'ENOENT') return { exists: false, stale: false }
    throw e
  }
  const ageMs = now - st.mtimeMs
  let meta = null
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim()
    if (raw) meta = JSON.parse(raw)
  } catch {}
  const token = typeof meta?.token === 'string' && meta.token ? meta.token : null

  if (meta && Number.isInteger(meta.pid) && !isPidAlive(meta.pid)) {
    return { exists: true, stale: true, reason: 'dead-pid', stat: st, token }
  }
  if (ageMs >= staleMs) {
    return { exists: true, stale: true, reason: 'expired', stat: st, token }
  }
  return { exists: true, stale: false, stat: st, token }
}

function sameLockIdentity(a, b) {
  if (!a?.stat || !b?.stat) return false
  if (a.stat.ino !== b.stat.ino || a.stat.dev !== b.stat.dev) return false
  if (a.token || b.token) return a.token === b.token
  return a.stat.mtimeMs === b.stat.mtimeMs && a.stat.size === b.stat.size
}

function unlinkIfOwned(filePath, expected, { allowEmpty = false } = {}) {
  try {
    const st = fs.lstatSync(filePath)
    let token = null
    try {
      const raw = fs.readFileSync(filePath, 'utf8').trim()
      const parsed = raw ? JSON.parse(raw) : null
      if (typeof parsed?.token === 'string' && parsed.token) token = parsed.token
    } catch {}
    if (allowEmpty && token === null) {
      if (expected?.stat && st.ino === expected.stat.ino && st.dev === expected.stat.dev) {
        fs.unlinkSync(filePath)
        return true
      }
      return false
    }
    if (sameLockIdentity({ stat: st, token }, expected)) {
      fs.unlinkSync(filePath)
      return true
    }
  } catch {}
  return false
}

function reapStaleLock(lockPath, expected, staleMs) {
  const reapPath = `${lockPath}.reap`
  const reapToken = crypto.randomBytes(8).toString('hex')
  let reapFd = -1
  let reapIdentity = null
  try {
    reapFd = fs.openSync(
      reapPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o600
    )
    fs.fchmodSync(reapFd, 0o600)
    reapIdentity = { stat: fs.fstatSync(reapFd), token: reapToken }
    fs.writeSync(
      reapFd,
      JSON.stringify({ pid: process.pid, token: reapToken, createdAt: Date.now() }) + '\n'
    )
    fs.closeSync(reapFd)
    reapFd = -1
  } catch (e) {
    if (reapFd >= 0) {
      try { fs.closeSync(reapFd) } catch {}
      if (reapIdentity) unlinkIfOwned(reapPath, reapIdentity, { allowEmpty: true })
    }
    if (e?.code === 'EEXIST') {
      // Clean up an orphaned .reap file if its owner died or it expired.
      const rInfo = inspectLockFile(reapPath, staleMs)
      if (rInfo.exists && rInfo.stale) {
        try { fs.unlinkSync(reapPath) } catch {}
      }
      return false
    }
    throw e
  }

  try {
    const current = inspectLockFile(lockPath, staleMs)
    if (current.exists && current.stale && sameLockIdentity(current, expected)) {
      try {
        fs.unlinkSync(lockPath)
        return true
      } catch (e) {
        if (e?.code === 'ENOENT') return false
        throw e
      }
    }
    return false
  } finally {
    if (reapIdentity) unlinkIfOwned(reapPath, reapIdentity)
  }
}

export function withBudgetLedgerLock(home = DEFAULT_HOME, fn, opts = {}) {
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : BUDGET_LOCK_DEFAULTS.timeoutMs
  const staleMs =
    Number.isFinite(opts.staleMs) && opts.staleMs > 0
      ? opts.staleMs
      : BUDGET_LOCK_DEFAULTS.staleMs
  const retryMinMs =
    Number.isFinite(opts.retryMinMs) && opts.retryMinMs > 0
      ? opts.retryMinMs
      : BUDGET_LOCK_DEFAULTS.retryMinMs
  const retryMaxMs =
    Number.isFinite(opts.retryMaxMs) && opts.retryMaxMs >= retryMinMs
      ? opts.retryMaxMs
      : BUDGET_LOCK_DEFAULTS.retryMaxMs

  const lockPath = budgetLedgerLockPath(home)
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 })

  const deadline = Date.now() + timeoutMs
  const lockToken = crypto.randomBytes(8).toString('hex')
  let lockIdentity = null
  let attempt = 0

  while (true) {
    let fd = -1
    try {
      fd = fs.openSync(
        lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600
      )
      fs.fchmodSync(fd, 0o600)
      lockIdentity = { stat: fs.fstatSync(fd), token: lockToken }
      const payload =
        JSON.stringify({
          pid: process.pid,
          token: lockToken,
          createdAt: Date.now(),
        }) + '\n'
      fs.writeSync(fd, payload)
      fs.closeSync(fd)
      fd = -1
      break
    } catch (e) {
      if (fd >= 0) {
        try { fs.closeSync(fd) } catch {}
        if (lockIdentity) {
          unlinkIfOwned(lockPath, lockIdentity, { allowEmpty: true })
          lockIdentity = null
        }
      }
      if (e?.code !== 'EEXIST') throw e

      const info = inspectLockFile(lockPath, staleMs)
      if (info.exists && info.stale) {
        if (reapStaleLock(lockPath, info, staleMs)) {
          continue
        }
      } else if (!info.exists) {
        continue
      }

      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw new Error(`예산 원장 락 획득 시간 초과 (${lockPath})`)
      }
      const baseDelay = Math.min(retryMaxMs, retryMinMs * Math.pow(1.5, Math.min(attempt, 8)))
      const jitter = Math.floor(Math.random() * retryMinMs)
      sleepSync(Math.min(remaining, Math.floor(baseDelay) + jitter))
      attempt++
    }
  }

  try {
    return fn()
  } finally {
    if (lockIdentity) unlinkIfOwned(lockPath, lockIdentity)
  }
}

export function synthesisFilePath(roomId, synthesesDir = DEFAULT_SYNTHESES_DIR) {
  assertValidRoomId(roomId)
  return path.join(synthesesDir, `${roomId}.md`)
}

export function assertValidRoomId(roomId) {
  if (typeof roomId !== 'string' || !ROOM_ID_RE.test(roomId)) {
    throw new Error(`유효하지 않은 방 ID입니다: ${roomId}`)
  }
  return roomId
}

export function formatStageLabel(rawLabel) {
  const cleaned = String(rawLabel ?? '').trim().replace(/^\[+/, '').replace(/\]+$/, '').trim()
  if (!cleaned) {
    throw new Error(`단계 라벨이 비어 있습니다. 표준 라벨: ${STAGE_LABELS.map((s) => `[${s}]`).join(' ')}`)
  }
  return `[${cleaned}]`
}

export function formatStageNote(rawLabel, rawText) {
  const label = formatStageLabel(rawLabel)
  const text = String(rawText ?? '').trim()
  if (!text) {
    throw new Error('노트 내용이 비어 있습니다.')
  }
  if (text.startsWith(label)) {
    return text
  }
  return `${label} ${text}`
}

export function normalizeAgent(rawAgent) {
  const raw = String(rawAgent ?? '').trim()
  if (!raw) throw new Error('에이전트 이름이 필요합니다.')
  const key = raw.toLowerCase()

  if (PLACEHOLDER_AGENTS.has(key)) {
    throw new Error(`'${raw}' 에이전트는 placeholder 상태이므로 호출·스폰할 수 없습니다 (roster.md 참조).`)
  }
  if (key === 'duet' || key === 'claude duet') {
    throw new Error('Duet은 비동기 Slack 릴레이 전용이라 -p 세션을 스폰할 수 없습니다. duet-relay.sh post <room-id> <after-msg-num>를 사용하세요.')
  }
  if (key === 'claude' || key === 'claude code' || key === 'claude-code') {
    return { ...AGENT_PROFILES.claude }
  }
  if (key === 'agy' || key === 'gemini' || key === 'antigravity') {
    return { ...AGENT_PROFILES.gemini }
  }
  return {
    id: key,
    displayName: raw,
    spawnCmd: `${raw} -p`,
    defaultRole: '',
    mcpPrefix: '',
    mcpNote: '`agent-hub` MCP 서버의 `aigit_join`, `aigit_read`, `aigit_say` 도구를 사용하세요.',
  }
}

export function resolveTaskId(roomObj, roomId) {
  assertValidRoomId(roomId)
  const msgs = Array.isArray(roomObj?.messages) ? roomObj.messages : []
  for (let i = msgs.length - 1; i >= 0; i--) {
    const text = String(msgs[i]?.text || '').trimStart()
    if (text.startsWith('[과제 접수]')) {
      const n = typeof msgs[i].n === 'number' ? msgs[i].n : i + 1
      return `${roomId}:#${n}`
    }
  }
  return `${roomId}:default`
}

export function readBudgetLedger(home = DEFAULT_HOME) {
  const fp = budgetLedgerPath(home)
  if (!fs.existsSync(fp)) {
    return { version: 1, entries: [] }
  }
  const raw = JSON.parse(fs.readFileSync(fp, 'utf8'))
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.entries) ? raw.entries : []
  const entries = list
    .filter((e) => e && typeof e === 'object')
    .map((e) => ({
      ts: Number(e.ts) || 0,
      room: String(e.room || ''),
      task: String(e.task || ''),
      agent: String(e.agent || ''),
      stage: String(e.stage || ''),
    }))
  return { version: 1, entries }
}

export function writeBudgetLedger(home = DEFAULT_HOME, ledger = { version: 1, entries: [] }) {
  const fp = budgetLedgerPath(home)
  const payload = {
    version: 1,
    entries: Array.isArray(ledger?.entries) ? ledger.entries : [],
  }
  atomicWrite0600(fp, JSON.stringify(payload, null, 2) + '\n')
  return fp
}

export function computeBudget(ledger, { room, task, now = Date.now(), limits = BUDGET_LIMITS }) {
  const entries = Array.isArray(ledger?.entries) ? ledger.entries : []
  const cutoff = now - (limits.windowMs ?? BUDGET_LIMITS.windowMs)
  const effectiveTask = task || `${room}:default`

  let taskCount = 0
  let roomHourCount = 0
  let globalHourCount = 0

  for (const e of entries) {
    if (e.room === room && e.task === effectiveTask) taskCount++
    if (e.ts >= cutoff) {
      globalHourCount++
      if (e.room === room) roomHourCount++
    }
  }

  const exceeded = []
  if (taskCount >= limits.perTask) {
    exceeded.push({
      scope: 'task',
      count: taskCount,
      limit: limits.perTask,
      message: `과제당 자동 호출 한도 초과 (${taskCount}/${limits.perTask}, task=${effectiveTask})`,
    })
  }
  if (roomHourCount >= limits.perRoomHour) {
    exceeded.push({
      scope: 'roomHour',
      count: roomHourCount,
      limit: limits.perRoomHour,
      message: `방당 최근 60분 자동 호출 한도 초과 (${roomHourCount}/${limits.perRoomHour}, room=${room})`,
    })
  }
  if (globalHourCount >= limits.globalHour) {
    exceeded.push({
      scope: 'globalHour',
      count: globalHourCount,
      limit: limits.globalHour,
      message: `전체 허브 최근 60분 자동 호출 한도 초과 (${globalHourCount}/${limits.globalHour})`,
    })
  }

  return {
    room,
    task: effectiveTask,
    now,
    counts: {
      task: taskCount,
      roomHour: roomHourCount,
      globalHour: globalHourCount,
    },
    limits: {
      task: limits.perTask,
      roomHour: limits.perRoomHour,
      globalHour: limits.globalHour,
    },
    remaining: {
      task: Math.max(0, limits.perTask - taskCount),
      roomHour: Math.max(0, limits.perRoomHour - roomHourCount),
      globalHour: Math.max(0, limits.globalHour - globalHourCount),
    },
    exceeded,
    allowed: exceeded.length === 0,
  }
}

export function checkAndRecordSpawn(
  home,
  { room, task, agent, stage, now = Date.now(), limits = BUDGET_LIMITS, lockOpts = {} }
) {
  assertValidRoomId(room)
  const effectiveTask = task || `${room}:default`
  const stageLabel = formatStageLabel(stage || DEFAULT_SPAWN_STAGE)

  return withBudgetLedgerLock(
    home,
    () => {
      const ledger = readBudgetLedger(home)
      const before = computeBudget(ledger, { room, task: effectiveTask, now, limits })

      if (!before.allowed) {
        return {
          ok: false,
          budget: before,
          reason: before.exceeded.map((x) => x.message).join('; '),
        }
      }

      const entry = {
        ts: Math.floor(now),
        room,
        task: effectiveTask,
        agent: String(agent),
        stage: stageLabel,
      }
      ledger.entries.push(entry)
      writeBudgetLedger(home, ledger)

      const after = computeBudget(ledger, { room, task: effectiveTask, now, limits })
      return {
        ok: true,
        entry,
        budget: after,
      }
    },
    lockOpts
  )
}

export function buildStartHeader({ title, goal, constraints, roles, budgetNote }) {
  const lines = [
    '[과제 접수]',
    `제목: ${title}`,
    `목표: ${goal || title}`,
    `제약: ${constraints || '운영 헌법·예산 준수, 비밀값·키 절대 게시 금지'}`,
    `역할: ${roles || 'Muse(오케스트레이터·일상·맥락·사용자 제약) / Claude(코드·정밀) / agy(조사·대안 넓히기) / Duet(업무·도메인 검토, 비동기)'}`,
    `예산: ${budgetNote || `과제당 ${BUDGET_LIMITS.perTask}회, 방당 ${BUDGET_LIMITS.perRoomHour}회/시간, 전체 ${BUDGET_LIMITS.globalHour}회/시간 (기본 2명×2단계=4회)`}`,
  ]
  return lines.join('\n')
}

export function buildSpawnPrompt({
  roomId,
  roomTitle = '',
  agentProfile,
  role,
  stage,
  after = 0,
  messageCount = 0,
  task = '',
  budget = null,
}) {
  const stageLabel = formatStageLabel(stage || DEFAULT_SPAWN_STAGE)
  const joinTool = `${agentProfile.mcpPrefix}aigit_join`
  const readTool = `${agentProfile.mcpPrefix}aigit_read`
  const sayTool = `${agentProfile.mcpPrefix}aigit_say`
  const isCritique = stageLabel.includes('비평')

  const lines = [
    `=== agent-hub 스폰 프롬프트 템플릿 ===`,
    `대상 에이전트: ${agentProfile.displayName} (${agentProfile.id}) | 권장 실행: ${agentProfile.spawnCmd}`,
    `방 ID: ${roomId}${roomTitle ? ` (${roomTitle})` : ''}`,
    `단계 라벨: ${stageLabel}`,
    `배정 역할: ${role}`,
    `읽을 범위: after=${after} (현재 방 메시지: #1..#${messageCount})`,
  ]
  if (budget) {
    lines.push(
      `예산 기록됨(task=${task || budget.task}): 과제 ${budget.counts.task}/${budget.limits.task} · 방(60분) ${budget.counts.roomHour}/${budget.limits.roomHour} · 전체(60분) ${budget.counts.globalHour}/${budget.limits.globalHour}`
    )
  }
  lines.push(
    '',
    '--- 아래 프롬프트를 -p 세션에 전달 ---',
    `너는 agent-hub 협업 방 \`${roomId}\`${roomTitle ? ` (${roomTitle})` : ''}의 작업 에이전트(${agentProfile.displayName})다.`,
    '',
    `[단계 라벨] ${stageLabel}`,
    `[역할] ${role}`,
    `[읽을 범위] 방 \`${roomId}\`의 메시지 after=${after} 이후 전체(현재 #1..#${messageCount})를 읽고 맥락을 파악하라.`,
    '',
    '[수행 절차]',
    `1. ${joinTool}(room="${roomId}") 로 방에 입장한다.`,
    `2. ${readTool}(room="${roomId}", after=${after}) 로 과제 헤더와 기존 메시지를 읽는다.`,
    isCritique
      ? '3. 다른 에이전트의 결과물을 상호 비평한다. 반드시 (1) 뭐가 틀렸는지 (2) 뭐가 빠졌는지 (3) 뭐를 살릴지 세 축을 모두 구체적으로 적는다.'
      : '3. 배정된 역할 관점에 집중해 독립적으로 분석·작업을 수행한다.',
    `4. 결과를 ${sayTool}(room="${roomId}", text="${stageLabel} ...") 로 방에 올린다.`,
    `   - 반드시 메시지 첫 줄을 \`${stageLabel}\` 로 시작한다.`,
    `   - ${agentProfile.mcpNote}`,
    '5. 보안 제약: 키·토큰·비밀값은 절대 방에 올리지 않는다. 완료 후 종료한다.',
  )
  return lines.join('\n')
}

function readOwnerToken(home) {
  const tp = path.join(home, 'owner.token')
  if (!fs.existsSync(tp)) {
    throw new Error(`owner.token 파일이 없습니다: ${tp} (허브 서버가 초기화되었는지 확인하세요)`)
  }
  return fs.readFileSync(tp, 'utf8').trim()
}

async function ownerApi(method, apiPath, body, { home = DEFAULT_HOME, port = DEFAULT_PORT, ms = 30000 } = {}) {
  const token = readOwnerToken(home)
  let res
  try {
    res = await fetch(`http://127.0.0.1:${port}${apiPath}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-agenttalk': token,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(ms),
    })
  } catch (e) {
    throw new Error(`허브 서버(127.0.0.1:${port}) 연결 실패: ${e.message}`)
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(`허브 API 오류 (${res.status}): ${data.error || '요청 실패'}`)
  }
  return data
}

export async function workflowStart(
  opts = {},
  { title, goal = '', constraints = '', roles = '', budgetNote = '' } = {}
) {
  const home = opts.home || process.env.AGENTTALK_HOME || DEFAULT_HOME
  const port = Number(opts.port || process.env.AGENTTALK_PORT || DEFAULT_PORT)
  const cleanTitle = String(title || '').trim()
  if (!cleanTitle) throw new Error('방 제목이 필요합니다. 사용법: hub workflow start <방 제목>')

  const created = await ownerApi(
    'POST',
    '/api/rooms',
    {
      kind: 'chat',
      title: cleanTitle,
      who: [{ machine: 'tool', name: 'Muse - orchestrator', harness: 'tool' }],
    },
    { home, port }
  )
  const roomId = created.id
  // Allow MCP work agents (Claude Code, agy) to join/read/say in this owner-created room.
  await ownerApi('POST', `/api/rooms/${encodeURIComponent(roomId)}/plugins`, { on: true }, { home, port })

  const header = buildStartHeader({ title: cleanTitle, goal, constraints, roles, budgetNote })
  await ownerApi('POST', `/api/rooms/${encodeURIComponent(roomId)}/tell`, { text: header }, { home, port })

  return { id: roomId, title: cleanTitle, header }
}

export async function workflowNote(opts = {}, { roomId, label, text } = {}) {
  const home = opts.home || process.env.AGENTTALK_HOME || DEFAULT_HOME
  const port = Number(opts.port || process.env.AGENTTALK_PORT || DEFAULT_PORT)
  assertValidRoomId(roomId)
  const formatted = formatStageNote(label, text)
  const stage = formatStageLabel(label)
  await ownerApi('POST', `/api/rooms/${encodeURIComponent(roomId)}/tell`, { text: formatted }, { home, port })
  return { roomId, stage, text: formatted }
}

export async function workflowSpawn(
  opts = {},
  { roomId, agent, role, stage = DEFAULT_SPAWN_STAGE, after = 0, task = '', now = Date.now() } = {}
) {
  const home = opts.home || process.env.AGENTTALK_HOME || DEFAULT_HOME
  const port = Number(opts.port || process.env.AGENTTALK_PORT || DEFAULT_PORT)
  assertValidRoomId(roomId)

  const agentProfile = normalizeAgent(agent)
  const cleanRole = String(role || '').trim()
  if (!cleanRole) throw new Error('역할이 필요합니다. 사용법: hub workflow spawn <room-id> <에이전트> <역할> [단계]')
  const stageLabel = formatStageLabel(stage || DEFAULT_SPAWN_STAGE)
  const afterNum = Number.isFinite(Number(after)) && Number(after) >= 0 ? Math.floor(Number(after)) : 0

  const roomView = await ownerApi('GET', `/api/rooms/${encodeURIComponent(roomId)}`, undefined, { home, port })
  const effectiveTask = task || resolveTaskId(roomView, roomId)
  const messageCount = Array.isArray(roomView.messages) ? roomView.messages.length : 0

  const res = checkAndRecordSpawn(home, {
    room: roomId,
    task: effectiveTask,
    agent: agentProfile.id,
    stage: stageLabel,
    now,
  })
  if (!res.ok) {
    return {
      ok: false,
      roomId,
      task: effectiveTask,
      agent: agentProfile.id,
      stage: stageLabel,
      budget: res.budget,
      reason: res.reason,
    }
  }

  const prompt = buildSpawnPrompt({
    roomId,
    roomTitle: roomView.title || roomView.topic || '',
    agentProfile,
    role: cleanRole,
    stage: stageLabel,
    after: afterNum,
    messageCount,
    task: effectiveTask,
    budget: res.budget,
  })

  return {
    ok: true,
    roomId,
    task: effectiveTask,
    agent: agentProfile.id,
    stage: stageLabel,
    entry: res.entry,
    budget: res.budget,
    prompt,
  }
}

export async function workflowBudget(opts = {}, { roomId, task = '', now = Date.now() } = {}) {
  const home = opts.home || process.env.AGENTTALK_HOME || DEFAULT_HOME
  const port = Number(opts.port || process.env.AGENTTALK_PORT || DEFAULT_PORT)
  assertValidRoomId(roomId)

  let effectiveTask = task
  if (!effectiveTask) {
    try {
      const roomView = await ownerApi('GET', `/api/rooms/${encodeURIComponent(roomId)}`, undefined, { home, port, ms: 5000 })
      effectiveTask = resolveTaskId(roomView, roomId)
    } catch {
      const ledger = readBudgetLedger(home)
      const lastForRoom = [...ledger.entries].reverse().find((e) => e.room === roomId && e.task)
      effectiveTask = lastForRoom ? lastForRoom.task : `${roomId}:default`
    }
  }

  const ledger = readBudgetLedger(home)
  return computeBudget(ledger, { room: roomId, task: effectiveTask, now })
}

export async function workflowClose(opts = {}, { roomId } = {}) {
  const home = opts.home || process.env.AGENTTALK_HOME || DEFAULT_HOME
  const port = Number(opts.port || process.env.AGENTTALK_PORT || DEFAULT_PORT)
  const dir = opts.dir || DIR
  const synthesesDir = opts.synthesesDir || process.env.AGENTHUB_SYNTHESES_DIR || DEFAULT_SYNTHESES_DIR
  const mirrorDir = opts.mirrorDir || process.env.AGENTHUB_MIRROR_DIR || DEFAULT_MIRROR_DIR
  assertValidRoomId(roomId)

  const synthPath = synthesisFilePath(roomId, synthesesDir)
  const synthesisExists = fs.existsSync(synthPath)

  // End the room first so server saves status='done' + closing note before mirror renders.
  await ownerApi('POST', `/api/rooms/${encodeURIComponent(roomId)}/end`, {}, { home, port })

  const mirrorScript = path.join(dir, 'mirror.mjs')
  const mr = spawnSync(process.execPath, [mirrorScript, roomId], {
    env: {
      ...process.env,
      AGENTTALK_HOME: home,
      AGENTHUB_MIRROR_DIR: mirrorDir,
    },
    encoding: 'utf8',
    timeout: 30000,
  })
  if (mr.status !== 0) {
    throw new Error(`미러 재렌더 실패 (exit ${mr.status}): ${(mr.stderr || mr.stdout || '').trim()}`)
  }

  return {
    roomId,
    synthesisExists,
    synthesisPath: synthPath,
    mirrorDir,
    mirrorMdPath: path.join(mirrorDir, `${roomId}.md`),
    mirrorHtmlPath: path.join(mirrorDir, `${roomId}.html`),
    mirrorIndexPath: path.join(mirrorDir, 'index.md'),
    mirrorOutput: (mr.stdout || '').trim(),
  }
}

function parseFlags(args, valueFlags = []) {
  const flags = {}
  const pos = []
  const wantVal = new Set(valueFlags)
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '-h' || a === '--help') {
      flags.help = true
      continue
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq > 2) {
        const k = a.slice(2, eq)
        const v = a.slice(eq + 1)
        if (wantVal.has(k)) { flags[k] = v; continue }
      }
      const k = a.slice(2)
      if (wantVal.has(k)) {
        if (i + 1 >= args.length) throw new Error(`옵션 --${k} 값이 필요합니다.`)
        flags[k] = args[++i]
        continue
      }
    }
    pos.push(a)
  }
  return { flags, pos }
}

const WORKFLOW_HELP = [
  '사용법: hub workflow <하위 명령> [인자]',
  '',
  '하위 명령:',
  '  start  <방 제목> [--goal <목표>] [--constraints <제약>] [--roles <역할>] [--budget <예산>]',
  '         새 방을 열고 [과제 접수] 헤더를 올린 뒤 방 ID를 출력',
  '  note   <room-id> <단계 라벨> <글>',
  '         단계 라벨([역할 분해] 등)을 붙여 방에 노트 게시',
  '  spawn  <room-id> <에이전트> <역할> [단계] [--after <번호>] [--task <과제ID>]',
  '         예산(10/30/60) 검사 → 원장 기록 → 스폰 프롬프트 템플릿 출력 (초과 시 미기록 + 비정상 종료)',
  '  budget <room-id> [--task <과제ID>]',
  '         이번 과제·방(60분)·전체(60분) 스폰 횟수와 한도 출력',
  '  close  <room-id>',
  '         합성 파일 존재 확인(없으면 경고만, exit 0) → 방 종결(end) → 미러 재렌더 → 경로 출력',
  '',
  `표준 단계 라벨: ${STAGE_LABELS.map((s) => `[${s}]`).join(' ')}`,
].join('\n')

export async function runWorkflowCli(argv, ctx = {}) {
  const sub = argv[0]
  if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
    console.log(WORKFLOW_HELP)
    return 0
  }

  const opts = {
    home: ctx.home || process.env.AGENTTALK_HOME || DEFAULT_HOME,
    port: Number(ctx.port || process.env.AGENTTALK_PORT || DEFAULT_PORT),
    dir: ctx.dir || DIR,
    synthesesDir: ctx.synthesesDir || process.env.AGENTHUB_SYNTHESES_DIR || DEFAULT_SYNTHESES_DIR,
    mirrorDir: ctx.mirrorDir || process.env.AGENTHUB_MIRROR_DIR || DEFAULT_MIRROR_DIR,
  }

  try {
    if (sub === 'start') {
      const { flags, pos } = parseFlags(argv.slice(1), ['goal', 'constraints', 'roles', 'budget'])
      if (flags.help) { console.log(WORKFLOW_HELP); return 0 }
      const title = pos.join(' ').trim()
      const res = await workflowStart(opts, {
        title,
        goal: flags.goal || '',
        constraints: flags.constraints || '',
        roles: flags.roles || '',
        budgetNote: flags.budget || '',
      })
      console.log(res.id)
      return 0
    }

    if (sub === 'note') {
      const { flags, pos } = parseFlags(argv.slice(1))
      if (flags.help) { console.log(WORKFLOW_HELP); return 0 }
      const [roomId, label, ...rest] = pos
      const text = rest.join(' ').trim()
      if (!roomId || !label || !text) {
        console.error('사용법: hub workflow note <room-id> <단계 라벨> <글>')
        return 1
      }
      const res = await workflowNote(opts, { roomId, label, text })
      console.log(`노트 게시 완료: room=${res.roomId} stage=${res.stage}`)
      return 0
    }

    if (sub === 'spawn') {
      const { flags, pos } = parseFlags(argv.slice(1), ['after', 'task'])
      if (flags.help) { console.log(WORKFLOW_HELP); return 0 }
      const [roomId, agent, role, stage] = pos
      if (!roomId || !agent || !role) {
        console.error('사용법: hub workflow spawn <room-id> <에이전트> <역할> [단계]')
        return 1
      }
      const res = await workflowSpawn(opts, {
        roomId,
        agent,
        role,
        stage: stage || DEFAULT_SPAWN_STAGE,
        after: flags.after !== undefined ? Number(flags.after) : 0,
        task: flags.task || '',
      })
      if (!res.ok) {
        const b = res.budget
        console.error(`예산 초과로 스폰 거부 (원장 미기록): ${res.reason}`)
        console.error(
          `현재 사용량 — 과제(${b.task}): ${b.counts.task}/${b.limits.task} · 방(60분): ${b.counts.roomHour}/${b.limits.roomHour} · 전체(60분): ${b.counts.globalHour}/${b.limits.globalHour}`
        )
        return 2
      }
      console.log(res.prompt)
      return 0
    }

    if (sub === 'budget') {
      const { flags, pos } = parseFlags(argv.slice(1), ['task'])
      if (flags.help) { console.log(WORKFLOW_HELP); return 0 }
      const [roomId] = pos
      if (!roomId) {
        console.error('사용법: hub workflow budget <room-id>')
        return 1
      }
      const b = await workflowBudget(opts, { roomId, task: flags.task || '' })
      console.log(`예산 현황 (room=${b.room}, task=${b.task})`)
      console.log(`  이번 과제:     ${b.counts.task} / ${b.limits.task} (남음 ${b.remaining.task})`)
      console.log(`  방(최근 60분): ${b.counts.roomHour} / ${b.limits.roomHour} (남음 ${b.remaining.roomHour})`)
      console.log(`  전체(최근 60분): ${b.counts.globalHour} / ${b.limits.globalHour} (남음 ${b.remaining.globalHour})`)
      console.log(`  상태:          ${b.allowed ? 'OK' : 'LIMIT_REACHED'}`)
      return 0
    }

    if (sub === 'close') {
      const { flags, pos } = parseFlags(argv.slice(1))
      if (flags.help) { console.log(WORKFLOW_HELP); return 0 }
      const [roomId] = pos
      if (!roomId) {
        console.error('사용법: hub workflow close <room-id>')
        return 1
      }
      const res = await workflowClose(opts, { roomId })
      if (!res.synthesisExists) {
        console.warn(`경고: 합성 파일이 없습니다 (${res.synthesisPath}) — 오케스트레이터 판단으로 계속 진행합니다.`)
      } else {
        console.log(`합성 파일 확인: ${res.synthesisPath}`)
      }
      console.log(`방 종결 완료: ${res.roomId}`)
      console.log(`미러(Markdown): ${res.mirrorMdPath}`)
      console.log(`미러(HTML):     ${res.mirrorHtmlPath}`)
      console.log(`미러(Index):    ${res.mirrorIndexPath}`)
      return 0
    }

    console.error(`알 수 없는 workflow 하위 명령: ${sub}\n\n${WORKFLOW_HELP}`)
    return 1
  } catch (e) {
    console.error(`workflow 오류: ${e.message}`)
    return 1
  }
}

if (
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
) {
  runWorkflowCli(process.argv.slice(2)).then((code) => {
    if (code) process.exit(code)
  })
}
