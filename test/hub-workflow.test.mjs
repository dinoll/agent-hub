// Tests for collaborative workflow helper (`workflow.mjs` and `hub workflow ...`):
// budget enforcement (10/task, 30/room/60m, 60/global/60m), 0600 ledger recording & query,
// stage note formatting, placeholder/duet rejection, and full start -> note -> spawn -> budget -> close flow.
// Uses an isolated temp HOME and dedicated test port 48972 (never touches port 48610 or live ~/.agenttalk).

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import {
  BUDGET_LIMITS,
  budgetLedgerLockPath,
  budgetLedgerPath,
  checkAndRecordSpawn,
  computeBudget,
  formatStageLabel,
  formatStageNote,
  normalizeAgent,
  readBudgetLedger,
  resolveTaskId,
} from '../workflow.mjs'

const D = path.resolve(import.meta.dirname, '..')
const nap = (ms) => new Promise((k) => setTimeout(k, ms))

function spawnAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', reject)
    child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }))
  })
}

async function waitHello(port, ms = 10000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/hello`)
      if (r.ok) return await r.json()
    } catch {}
    await nap(100)
  }
  throw new Error(`server on port ${port} did not become ready`)
}

test('workflow.mjs unit: stage formatting, agent validation, and 10/30/60 budget ledger limits', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-wf-unit-'))
  try {
    // Stage label & note formatting
    assert.equal(formatStageLabel('병렬 작업'), '[병렬 작업]')
    assert.equal(formatStageLabel('[상호 비평]'), '[상호 비평]')
    assert.equal(formatStageNote('역할 분해', 'Claude: 구현 / agy: 대안'), '[역할 분해] Claude: 구현 / agy: 대안')
    assert.equal(formatStageNote('[합성]', '[합성] 이미 라벨 포함'), '[합성] 이미 라벨 포함')
    assert.throws(() => formatStageLabel('   '))
    assert.throws(() => formatStageNote('합성', '   '))

    // Agent validation: placeholders and async-only Duet cannot be -p spawned
    assert.equal(normalizeAgent('claude').id, 'claude')
    assert.equal(normalizeAgent('agy').id, 'gemini')
    assert.equal(normalizeAgent('Gemini').id, 'gemini')
    assert.throws(() => normalizeAgent('dots'), /placeholder/)
    assert.throws(() => normalizeAgent('genexis'), /placeholder/)
    assert.throws(() => normalizeAgent('duet'), /duet-relay\.sh/)

    // Task ID resolution ignores intermediate stage notes and advances only on new [과제 접수]
    assert.equal(
      resolveTaskId(
        {
          messages: [
            { n: 1, text: '[과제 접수]\n제목: 테스트' },
            { n: 2, text: '[역할 분해] Claude / agy' },
          ],
        },
        'room1'
      ),
      'room1:#1'
    )
    assert.equal(
      resolveTaskId(
        {
          messages: [
            { n: 1, text: '[과제 접수]\n제목: 1차' },
            { n: 5, text: '[과제 접수]\n제목: 2차' },
            { n: 6, text: '[병렬 작업] 작업 중' },
          ],
        },
        'room1'
      ),
      'room1:#5'
    )
    assert.equal(resolveTaskId({ messages: [] }, 'room1'), 'room1:default')

    // Missing ledger starts empty cleanly
    const initial = readBudgetLedger(H)
    assert.deepEqual(initial.entries, [])
    const baseNow = Date.UTC(2026, 11, 15, 10, 0, 0)

    // 1. Per-task limit (10)
    for (let i = 0; i < BUDGET_LIMITS.perTask; i++) {
      const r = checkAndRecordSpawn(H, {
        room: 'roomA',
        task: 'roomA:#1',
        agent: i % 2 === 0 ? 'claude' : 'gemini',
        stage: i < 5 ? '병렬 작업' : '상호 비평',
        now: baseNow + i * 1000,
      })
      assert.equal(r.ok, true, `spawn #${i + 1} should pass`)
      assert.equal(r.entry.room, 'roomA')
      assert.equal(r.entry.task, 'roomA:#1')
      assert.ok(typeof r.entry.ts === 'number')
    }

    // Verify 0600 file permissions on workflow-budget.json
    const lp = budgetLedgerPath(H)
    assert.equal(fs.statSync(lp).mode & 0o777, 0o600, 'workflow-budget.json must be mode 0600')

    // 11th spawn in same task MUST fail and NOT write to ledger
    const overTask = checkAndRecordSpawn(H, {
      room: 'roomA',
      task: 'roomA:#1',
      agent: 'claude',
      stage: '상호 비평',
      now: baseNow + 20_000,
    })
    assert.equal(overTask.ok, false)
    assert.match(overTask.reason, /과제당/)
    assert.equal(readBudgetLedger(H).entries.length, 10, 'rejected spawn must not be written to ledger')

    // 2. Per-room 60-minute limit (30): add 2 more tasks of 10 each in roomA -> 30 total
    for (const taskId of ['roomA:#2', 'roomA:#3']) {
      for (let i = 0; i < 10; i++) {
        const r = checkAndRecordSpawn(H, {
          room: 'roomA',
          task: taskId,
          agent: 'claude',
          stage: '병렬 작업',
          now: baseNow + 30_000 + i * 100,
        })
        assert.equal(r.ok, true)
      }
    }
    assert.equal(readBudgetLedger(H).entries.length, 30)

    // 31st spawn in roomA (even on a fresh task #4) MUST fail on room 60m cap (30/30)
    const overRoom = checkAndRecordSpawn(H, {
      room: 'roomA',
      task: 'roomA:#4',
      agent: 'gemini',
      stage: '병렬 작업',
      now: baseNow + 60_000,
    })
    assert.equal(overRoom.ok, false)
    assert.match(overRoom.reason, /방당/)
    assert.equal(readBudgetLedger(H).entries.length, 30)

    // 3. Global 60-minute limit (60): add 30 more spawns in roomB -> 60 total hub-wide
    for (const taskId of ['roomB:#1', 'roomB:#2', 'roomB:#3']) {
      for (let i = 0; i < 10; i++) {
        const r = checkAndRecordSpawn(H, {
          room: 'roomB',
          task: taskId,
          agent: 'gemini',
          stage: '병렬 작업',
          now: baseNow + 70_000 + i * 100,
        })
        assert.equal(r.ok, true)
      }
    }
    assert.equal(readBudgetLedger(H).entries.length, 60)

    // 61st spawn in a brand-new roomC MUST fail on global 60m cap (60/60)
    const overGlobal = checkAndRecordSpawn(H, {
      room: 'roomC',
      task: 'roomC:#1',
      agent: 'claude',
      stage: '병렬 작업',
      now: baseNow + 120_000,
    })
    assert.equal(overGlobal.ok, false)
    assert.match(overGlobal.reason, /전체/)
    assert.equal(readBudgetLedger(H).entries.length, 60)

    // After 61 minutes, rolling 60m window clears and roomC can spawn again
    const afterWindow = checkAndRecordSpawn(H, {
      room: 'roomC',
      task: 'roomC:#1',
      agent: 'claude',
      stage: '병렬 작업',
      now: baseNow + 65 * 60 * 1000,
    })
    assert.equal(afterWindow.ok, true)
    const snap = computeBudget(readBudgetLedger(H), {
      room: 'roomC',
      task: 'roomC:#1',
      now: baseNow + 65 * 60 * 1000,
    })
    assert.equal(snap.counts.task, 1)
    assert.equal(snap.counts.roomHour, 1)
    assert.equal(snap.counts.globalHour, 1)
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('hub workflow CLI E2E: start, note, spawn, budget cap rejection, close & mirror render', { timeout: 45000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-wf-e2e-'))
  const MIRROR_DIR = path.join(H, 'mirror')
  const SYNTH_DIR = path.join(H, 'syntheses')
  const PORT = 48972

  const srvEnv = {
    ...process.env,
    AGENTTALK_HOME: H,
    AGENTTALK_PORT: String(PORT),
    AGENTTALK_NO_AUTOUPDATE: '1',
    AGENTTALK_LOCAL_PEERS: 'python',
  }
  // Pin app dir so aigit.mjs runs directly from fork directory in temp HOME (matching hub-trash.test.mjs)
  fs.writeFileSync(path.join(H, 'config.json'), JSON.stringify({ app: D }), { mode: 0o600 })

  const srv = spawn(process.execPath, [path.join(D, 'server.mjs')], {
    env: srvEnv,
    stdio: 'ignore',
  })

  const runCli = (args) =>
    spawnSync(process.execPath, [path.join(D, 'aigit.mjs'), ...args], {
      env: {
        ...srvEnv,
        AGENTHUB_MIRROR_DIR: MIRROR_DIR,
        AGENTHUB_SYNTHESES_DIR: SYNTH_DIR,
      },
      encoding: 'utf8',
      timeout: 20000,
    })

  try {
    const hello = await waitHello(PORT)
    assert.equal(hello.app, 'agenttalk')
    assert.deepEqual(Object.keys(hello).sort(), ['app', 'version'])

    const ownerTok = fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim()
    const getRoom = async (rid) => {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/rooms/${rid}`, {
        headers: { 'x-agenttalk': ownerTok, connection: 'close' },
      })
      assert.equal(r.status, 200)
      return r.json()
    }

    // 1. workflow start: opens room, enables plugins, posts [과제 접수] header, prints room id
    const startRes = runCli([
      'workflow',
      'start',
      '집단 지성 테스트 방',
      '--goal',
      '워크플로우 E2E 검증',
      '--constraints',
      '원본 aigit 미접촉',
    ])
    assert.equal(startRes.status, 0, startRes.stderr)
    const roomId = startRes.stdout.trim()
    assert.match(roomId, /^[a-zA-Z0-9_-]+$/)

    const roomAfterStart = await getRoom(roomId)
    assert.equal(roomAfterStart.title, '집단 지성 테스트 방')
    assert.equal(roomAfterStart.plugins, true, 'workflow start must enable plugins so MCP workers can join')
    assert.ok(roomAfterStart.messages.length >= 1)
    assert.ok(roomAfterStart.messages[0].text.startsWith('[과제 접수]'))
    assert.match(roomAfterStart.messages[0].text, /목표: 워크플로우 E2E 검증/)
    assert.match(roomAfterStart.messages[0].text, /제약: 원본 aigit 미접촉/)

    // 2. workflow note: stage label formatting
    const noteRes = runCli([
      'workflow',
      'note',
      roomId,
      '역할 분해',
      'Claude: 구현 정밀 / agy: 대안 탐색',
    ])
    assert.equal(noteRes.status, 0, noteRes.stderr)
    const roomAfterNote = await getRoom(roomId)
    assert.equal(
      roomAfterNote.messages.at(-1).text,
      '[역할 분해] Claude: 구현 정밀 / agy: 대안 탐색'
    )

    // 3. workflow spawn: records ledger + prints prompt template (room id, read range, role, aigit_say, stage label)
    const spawn1 = runCli(['workflow', 'spawn', roomId, 'claude', '코드·정밀 검토', '병렬 작업'])
    assert.equal(spawn1.status, 0, spawn1.stderr)
    assert.ok(spawn1.stdout.includes(roomId), 'prompt must include room id')
    assert.ok(spawn1.stdout.includes('after=0'), 'prompt must include read range')
    assert.ok(spawn1.stdout.includes('코드·정밀 검토'), 'prompt must include role')
    assert.ok(spawn1.stdout.includes('aigit_say'), 'prompt must include aigit_say instruction')
    assert.ok(spawn1.stdout.includes('[병렬 작업]'), 'prompt must include stage label')
    assert.ok(!spawn1.stdout.includes(ownerTok), 'prompt must never leak owner token')

    const spawn2 = runCli(['workflow', 'spawn', roomId, 'agy', 'Claude 결과 비평', '상호 비평'])
    assert.equal(spawn2.status, 0, spawn2.stderr)
    assert.ok(spawn2.stdout.includes('[상호 비평]'))
    assert.match(spawn2.stdout, /뭐가 틀렸는지/)

    // Ledger file permissions & entries check
    const lp = budgetLedgerPath(H)
    assert.equal(fs.statSync(lp).mode & 0o777, 0o600)
    const ledger = readBudgetLedger(H)
    assert.equal(ledger.entries.length, 2)
    assert.equal(ledger.entries[0].agent, 'claude')
    assert.equal(ledger.entries[0].stage, '[병렬 작업]')
    assert.equal(ledger.entries[1].agent, 'gemini')
    assert.equal(ledger.entries[1].stage, '[상호 비평]')

    // 4. workflow budget: reports task/room/global counts
    const budRes = runCli(['workflow', 'budget', roomId])
    assert.equal(budRes.status, 0, budRes.stderr)
    assert.match(budRes.stdout, /2 \/ 10/)
    assert.match(budRes.stdout, /2 \/ 30/)
    assert.match(budRes.stdout, /2 \/ 60/)

    // 5. Exhaust remaining 8 task spawns, then verify 11th is rejected (non-zero exit, not recorded)
    for (let i = 0; i < 8; i++) {
      const r = runCli(['workflow', 'spawn', roomId, i % 2 === 0 ? 'claude' : 'agy', `역할-${i}`])
      assert.equal(r.status, 0, `spawn ${i + 3} failed: ${r.stderr}`)
    }
    assert.equal(readBudgetLedger(H).entries.length, 10)

    const overRes = runCli(['workflow', 'spawn', roomId, 'claude', '초과 테스트', '상호 비평'])
    assert.notEqual(overRes.status, 0, 'spawn over budget must exit non-zero')
    assert.match(overRes.stderr, /예산 초과/)
    assert.equal(readBudgetLedger(H).entries.length, 10, 'over-budget spawn must NOT be written to ledger')

    // 6. workflow close WITHOUT synthesis file: warns, exits 0, ends room, renders mirror
    const closeNoSynth = runCli(['workflow', 'close', roomId])
    assert.equal(closeNoSynth.status, 0, `close without synthesis must still exit 0: ${closeNoSynth.stderr}`)
    assert.match(closeNoSynth.stderr + closeNoSynth.stdout, /경고: 합성 파일이 없습니다/)
    assert.ok(closeNoSynth.stdout.includes(path.join(MIRROR_DIR, `${roomId}.md`)))

    const roomAfterClose = await getRoom(roomId)
    assert.equal(roomAfterClose.status, 'done')

    const mirrorMd = fs.readFileSync(path.join(MIRROR_DIR, `${roomId}.md`), 'utf8')
    assert.ok(mirrorMd.includes('[과제 접수]'))
    assert.ok(mirrorMd.includes('[역할 분해]'))
    assert.ok(mirrorMd.includes('`done`'))
    assert.ok(fs.existsSync(path.join(MIRROR_DIR, `${roomId}.html`)))
    assert.ok(fs.existsSync(path.join(MIRROR_DIR, 'index.md')))

    // 7. workflow close WITH synthesis file: confirms file without warning, exits 0
    const start2 = runCli(['workflow', 'start', '합성 파일 있는 방'])
    assert.equal(start2.status, 0, start2.stderr)
    const roomId2 = start2.stdout.trim()
    fs.mkdirSync(SYNTH_DIR, { recursive: true })
    fs.writeFileSync(path.join(SYNTH_DIR, `${roomId2}.md`), '# 합성 테스트\n완료\n', 'utf8')

    const closeWithSynth = runCli(['workflow', 'close', roomId2])
    assert.equal(closeWithSynth.status, 0, closeWithSynth.stderr)
    assert.match(closeWithSynth.stdout, /합성 파일 확인:/)
    assert.ok(!closeWithSynth.stderr.includes('경고: 합성 파일이 없습니다'))
    assert.ok(fs.existsSync(path.join(MIRROR_DIR, `${roomId2}.md`)))
  } finally {
    srv.kill('SIGTERM')
    await nap(200)
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('workflow.mjs unit: concurrent checkAndRecordSpawn preserves all entries, enforces cap atomically, and recovers stale locks', { timeout: 30000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-wf-conc-unit-'))
  const wfUrl = pathToFileURL(path.join(D, 'workflow.mjs')).href
  const runWorker = (payload) =>
    spawnAsync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { checkAndRecordSpawn } from ${JSON.stringify(wfUrl)};
const p = JSON.parse(process.argv[1]);
const res = checkAndRecordSpawn(p.home, p.args);
process.stdout.write(JSON.stringify(res));`,
        JSON.stringify(payload),
      ],
      { env: process.env }
    )

  try {
    const baseNow = Date.UTC(2026, 11, 15, 11, 0, 0)

    // 1. Two simultaneous spawns (exact claude + gemini parallel case)
    const pair = await Promise.all([
      runWorker({
        home: H,
        args: { room: 'beadea1c', task: 'beadea1c:#1', agent: 'claude', stage: '병렬 작업', now: baseNow },
      }),
      runWorker({
        home: H,
        args: { room: 'beadea1c', task: 'beadea1c:#1', agent: 'gemini', stage: '병렬 작업', now: baseNow },
      }),
    ])
    for (const r of pair) {
      assert.equal(r.status, 0, r.stderr)
      const parsed = JSON.parse(r.stdout)
      assert.equal(parsed.ok, true)
    }

    const ledgerAfter2 = readBudgetLedger(H)
    assert.equal(ledgerAfter2.entries.length, 2, 'both concurrent entries must be preserved')
    assert.deepEqual(
      ledgerAfter2.entries.map((e) => e.agent).sort(),
      ['claude', 'gemini']
    )
    const snap2 = computeBudget(ledgerAfter2, { room: 'beadea1c', task: 'beadea1c:#1', now: baseNow })
    assert.equal(snap2.counts.task, 2)
    assert.equal(snap2.counts.roomHour, 2)
    assert.equal(snap2.counts.globalHour, 2)
    assert.equal(fs.statSync(budgetLedgerPath(H)).mode & 0o777, 0o600)
    assert.equal(fs.existsSync(budgetLedgerLockPath(H)), false, 'lock file must be cleaned up')

    // 2. Stress with 6 concurrent spawns + atomic boundary enforcement at 10/10
    const burst = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        runWorker({
          home: H,
          args: {
            room: 'beadea1c',
            task: 'beadea1c:#1',
            agent: i % 2 === 0 ? 'claude' : 'gemini',
            stage: `병렬-${i}`,
            now: baseNow + 1000 + i,
          },
        })
      )
    )
    for (const r of burst) {
      assert.equal(r.status, 0, r.stderr)
      assert.equal(JSON.parse(r.stdout).ok, true)
    }
    assert.equal(readBudgetLedger(H).entries.length, 8)

    // Add 1 more to reach 9/10, then race 4 simultaneous workers for the last slot
    const ninth = checkAndRecordSpawn(H, {
      room: 'beadea1c',
      task: 'beadea1c:#1',
      agent: 'claude',
      stage: '상호 비평',
      now: baseNow + 2000,
    })
    assert.equal(ninth.ok, true)

    const boundary = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        runWorker({
          home: H,
          args: {
            room: 'beadea1c',
            task: 'beadea1c:#1',
            agent: `worker-${i}`,
            stage: '상호 비평',
            now: baseNow + 3000 + i,
          },
        })
      )
    )
    const boundaryParsed = boundary.map((r) => {
      assert.equal(r.status, 0, r.stderr)
      return JSON.parse(r.stdout)
    })
    const okCount = boundaryParsed.filter((x) => x.ok).length
    const failCount = boundaryParsed.filter((x) => !x.ok).length
    assert.equal(okCount, 1, 'strictly one concurrent spawn may take the 10/10 slot')
    assert.equal(failCount, 3, 'remaining concurrent spawns must be rejected')
    assert.equal(readBudgetLedger(H).entries.length, 10)
    assert.equal(fs.existsSync(budgetLedgerLockPath(H)), false)

    // 3. Stale lock recovery: dead PID lockfile is reaped immediately
    const deadChild = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' })
    const deadPid = deadChild.pid
    assert.ok(Number.isInteger(deadPid) && deadPid > 1)
    const lockPath = budgetLedgerLockPath(H)
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: deadPid, token: 'dead-lock-token', createdAt: Date.now() }) + '\n',
      { mode: 0o600 }
    )
    const afterDeadLock = checkAndRecordSpawn(H, {
      room: 'roomStale',
      task: 'roomStale:#1',
      agent: 'claude',
      stage: '병렬 작업',
      now: baseNow + 4000,
    })
    assert.equal(afterDeadLock.ok, true)
    assert.equal(fs.existsSync(lockPath), false)

    // 4. Stale lock recovery: expired-mtime lockfile (even with live PID) is reaped
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, token: 'old-live-token', createdAt: Date.now() - 60_000 }) + '\n',
      { mode: 0o600 }
    )
    const pastSec = (Date.now() - 10_000) / 1000
    fs.utimesSync(lockPath, pastSec, pastSec)
    const afterExpiredLock = checkAndRecordSpawn(H, {
      room: 'roomStale',
      task: 'roomStale:#1',
      agent: 'gemini',
      stage: '병렬 작업',
      now: baseNow + 5000,
      lockOpts: { staleMs: 500, timeoutMs: 3000 },
    })
    assert.equal(afterExpiredLock.ok, true)
    assert.equal(fs.existsSync(lockPath), false)
    assert.equal(
      readBudgetLedger(H).entries.filter((e) => e.room === 'roomStale').length,
      2
    )
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('hub workflow CLI concurrent spawn regression: parallel claude + agy spawns keep both entries and count=2', { timeout: 30000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-wf-conc-cli-'))
  const PORT = 48973

  const srvEnv = {
    ...process.env,
    AGENTTALK_HOME: H,
    AGENTTALK_PORT: String(PORT),
    AGENTTALK_NO_AUTOUPDATE: '1',
    AGENTTALK_LOCAL_PEERS: 'python',
  }
  fs.writeFileSync(path.join(H, 'config.json'), JSON.stringify({ app: D }), { mode: 0o600 })

  const srv = spawn(process.execPath, [path.join(D, 'server.mjs')], {
    env: srvEnv,
    stdio: 'ignore',
  })

  const runCliAsync = (args) =>
    spawnAsync(process.execPath, [path.join(D, 'aigit.mjs'), ...args], {
      env: srvEnv,
    })

  try {
    const hello = await waitHello(PORT)
    assert.equal(hello.app, 'agenttalk')
    assert.deepEqual(Object.keys(hello).sort(), ['app', 'version'])

    const ownerTok = fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim()

    const startRes = await runCliAsync(['workflow', 'start', '동시 스폰 회귀 방'])
    assert.equal(startRes.status, 0, startRes.stderr)
    const roomId = startRes.stdout.trim()
    assert.match(roomId, /^[a-zA-Z0-9_-]+$/)

    // Execute two CLI `workflow spawn` processes in parallel (claude + agy)
    const [claudeRes, agyRes] = await Promise.all([
      runCliAsync(['workflow', 'spawn', roomId, 'claude', '코드·정밀 분석', '병렬 작업']),
      runCliAsync(['workflow', 'spawn', roomId, 'agy', '조사·대안 넓히기', '병렬 작업']),
    ])

    assert.equal(claudeRes.status, 0, claudeRes.stderr)
    assert.equal(agyRes.status, 0, agyRes.stderr)
    assert.ok(claudeRes.stdout.includes('예산 기록됨'), 'claude spawn must print budget recorded line')
    assert.ok(agyRes.stdout.includes('예산 기록됨'), 'agy spawn must print budget recorded line')
    assert.ok(!claudeRes.stdout.includes(ownerTok), 'must never leak owner token')
    assert.ok(!agyRes.stdout.includes(ownerTok), 'must never leak owner token')

    // Serialized updates must produce distinct 1/10 and 2/10 counts across the two outputs
    const outputs = [claudeRes.stdout, agyRes.stdout]
    assert.equal(outputs.filter((o) => o.includes('과제 1/10')).length, 1)
    assert.equal(outputs.filter((o) => o.includes('과제 2/10')).length, 1)

    // Verify ledger on disk has both entries, mode 0600, and no leftover lock file
    const lp = budgetLedgerPath(H)
    assert.equal(fs.statSync(lp).mode & 0o777, 0o600)
    assert.equal(fs.existsSync(budgetLedgerLockPath(H)), false)
    const ledger = readBudgetLedger(H)
    assert.equal(ledger.entries.length, 2, 'ledger must keep both concurrent spawns')
    assert.deepEqual(
      ledger.entries.map((e) => e.agent).sort(),
      ['claude', 'gemini']
    )

    // Verify `hub workflow budget <roomId>` reports 2 / 10
    const budRes = await runCliAsync(['workflow', 'budget', roomId])
    assert.equal(budRes.status, 0, budRes.stderr)
    assert.match(budRes.stdout, /2 \/ 10/)
    assert.match(budRes.stdout, /2 \/ 30/)
    assert.match(budRes.stdout, /2 \/ 60/)
  } finally {
    srv.kill('SIGTERM')
    await nap(200)
    fs.rmSync(H, { recursive: true, force: true })
  }
})
