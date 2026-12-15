// P1-3 & B0/B4 regression tests:
// - B0: importing muse-bridge.mjs does not spawn aside repl or hang event loop
// - P1-3: aside, dots, and muse bridges unify MAX_OUT to ROOM_MAX (6000) and persist overflow artifacts
// - B4 + non-blocking: posting path (normal / artifact / double-failure chunking with retry) + real server.mjs e2e say->aside test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import * as R from '../room.mjs'
import * as asideBridge from '../aside-bridge.mjs'
import * as dotsBridge from '../dots-bridge.mjs'
import * as museBridge from '../muse-bridge.mjs'
import { postFormattedOutput, formatToolOutput } from '../tool-bridge.mjs'

const D = path.resolve(import.meta.dirname, '..')
const nap = (ms) => new Promise((k) => setTimeout(k, ms))

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

async function waitHello(port, ms = 10000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/hello`)
      if (r.ok) return await r.json()
    } catch {}
    await nap(80)
  }
  throw new Error(`server on port ${port} did not become ready`)
}

test('P1-3: aside, dots, and muse bridges unify MAX_OUT to room MAX (6000) and persist overflow artifacts without silent truncation', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-bridges-'))
  try {
    const bridges = [
      ['aside', asideBridge],
      ['dots', dotsBridge],
      ['muse', museBridge],
    ]
    for (const [name, mod] of bridges) {
      assert.equal(mod.MAX_OUT, R.MAX, `${name}-bridge MAX_OUT must match ROOM_MAX (${R.MAX})`)

      // 5900 chars (previously silently truncated at 5800) must NOT be truncated
      const len5900 = `${name}-` + 'A'.repeat(5900 - name.length - 1)
      const res5900 = mod.formatOutput(len5900, 'room-b1', { home: H })
      assert.equal(res5900.truncated, false, `${name}-bridge must not truncate 5900-char text`)
      assert.equal(res5900.artifactPath, null)
      assert.equal(res5900.text, len5900)

      // 6500 chars must save 0600 artifact with 100% original text and return <=6000 pointer message
      const len6500 = `${name}-START-` + '가나다라1234'.repeat(815) + '-END'
      const res6500 = mod.formatOutput(len6500, 'room-b1', { home: H })
      assert.equal(res6500.truncated, true, `${name}-bridge must truncate 6500-char text with artifact pointer`)
      assert.ok(res6500.text.length <= R.MAX, `${name}-bridge formatted text must fit within ROOM_MAX`)
      assert.ok(res6500.artifactPath, `${name}-bridge must save overflow artifact`)
      assert.ok(path.basename(res6500.artifactPath).startsWith(`${name}-`))
      assert.ok(res6500.text.includes(res6500.artifactPath))
      assert.equal(fs.statSync(res6500.artifactPath).mode & 0o777, 0o600)
      assert.equal(fs.readFileSync(res6500.artifactPath, 'utf8'), len6500)

      const r = R.newChat({ who: [{ name, machine: 'tool' }] })
      assert.doesNotThrow(() => R.post(r, name, res6500.text))
    }
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P1-3 (B4 & non-blocking): all three bridges postOutput handles artifact pointer and double-failure say->aside chunking with retry', async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-bridges-post-h-'))
  const FB = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-bridges-post-fb-'))
  try {
    fs.writeFileSync(path.join(H, 'artifacts'), 'blocker', { mode: 0o600 })
    fs.writeFileSync(path.join(FB, 'agenthub-artifacts'), 'blocker', { mode: 0o600 })

    const bridges = [
      ['aside', asideBridge],
      ['dots', dotsBridge],
      ['muse', museBridge],
    ]
    const bigText = 'BEGIN-' + '0123456789'.repeat(1300) + '-FINISH'

    for (const [name, mod] of bridges) {
      const sent = []
      let failOnce = true
      const res = await mod.postOutput({
        rawText: bigText,
        roomId: `room-${name}`,
        firstAct: 'say',
        formatOpts: { home: H, fallbackDir: FB },
        retryOpts: { chunkRetries: 2, retryDelayMs: 5 },
        postFn: async (act, text) => {
          // Simulate a transient failure on the first aside chunk, succeeding on retry
          if (act === 'aside' && failOnce) {
            failOnce = false
            throw new Error('HTTP 503 temporary unavailable')
          }
          sent.push({ act, text })
        },
      })
      assert.equal(res.failedChunks.length, 0, `${name}-bridge retry must recover from transient 503`)
      assert.equal(sent.length, res.formatted.chunks.length)
      assert.equal(sent[0].act, 'say')
      for (let i = 1; i < sent.length; i++) {
        assert.equal(sent[i].act, 'aside')
        assert.ok(sent[i].text.length <= R.MAX)
      }
      assert.ok(sent[0].text.includes('BEGIN-'))
      assert.ok(sent[sent.length - 1].text.includes('-FINISH'))
    }
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
    fs.rmSync(FB, { recursive: true, force: true })
  }
})

test('P1-3 (B4 e2e): real server.mjs accepts say followed by aside chunks for PROGRAMS (toolrun) participant', async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-bridges-e2e-h-'))
  const FB = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-bridges-e2e-fb-'))
  const port = await freePort()
  const srv = spawn(process.execPath, [path.join(D, 'server.mjs')], {
    env: { ...process.env, AGENTTALK_HOME: H, AGENTTALK_PORT: String(port), AGENTTALK_NO_OPEN: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    await waitHello(port)
    const ownerTok = fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim()
    const api = async (method, p, { token = ownerTok, body } = {}) => {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, {
        method,
        headers: { 'x-agenttalk': token, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`)
      return j
    }

    // 1. Register toolrun bridge and create a room with a toolrun participant
    await api('POST', '/api/toolrun', { body: { tools: [{ tool: 'claude', name: 'Claude Code', harness: 'claude' }] } })
    const created = await api('POST', '/api/rooms', {
      body: { kind: 'chat', who: [{ key: 'tool:claude', name: 'Claude Code', machine: 'toolrun', tool: 'claude', harness: 'claude' }] },
    })
    const roomId = created.id
    const { seats } = await api('POST', '/api/toolrun', { body: { tools: [{ tool: 'claude', name: 'Claude Code', harness: 'claude' }] } })
    const seat = seats.find((s) => s.room === roomId)
    assert.ok(seat, 'toolrun seat must be issued')
    const seatTok = seat.code.split('.').slice(2).join('.')

    // 2. Owner sends a message to trigger the participant's turn, then participant polls wait
    await api('POST', `/api/rooms/${roomId}/tell`, { body: { text: 'hello' } })
    const waitRes = await api('GET', `/api/rooms/${roomId}/wait`, { token: seatTok })
    assert.equal(waitRes.state, 'turn')

    // 3. Block both primary & fallback dirs so postFormattedOutput uses say + aside chunking
    fs.writeFileSync(path.join(H, 'artifacts'), 'blocker', { mode: 0o600 })
    fs.writeFileSync(path.join(FB, 'agenthub-artifacts'), 'blocker', { mode: 0o600 })
    const bigReply = 'E2E-HEAD-' + '가나다라마바사아자차'.repeat(1300) + '-E2E-TAIL'

    const posted = await postFormattedOutput({
      rawText: bigReply,
      firstAct: 'say',
      roomId,
      chunkRetries: 2,
      retryDelayMs: 10,
      formatFn: (t) => formatToolOutput(t, { home: H, fallbackDir: FB, roomId, tool: 'claude' }),
      postFn: (act, text) => api('POST', `/api/rooms/${roomId}/${act}`, { token: seatTok, body: { text, req: `${act}-${Math.random()}` } }),
    })
    assert.equal(posted.failedChunks.length, 0)
    assert.ok(posted.sentCount >= 3, `expected >=3 chunks posted, got ${posted.sentCount}`)

    // 4. Verify all chunks arrived in order in the real room messages
    const room = await api('GET', `/api/rooms/${roomId}`)
    const talkMsgs = room.messages.filter((m) => m.from === 'Claude Code' && m.kind === 'talk')
    assert.equal(talkMsgs.length, posted.sentCount, 'all say + aside chunks must be stored in room')
    assert.ok(talkMsgs[0].text.includes('E2E-HEAD-'))
    assert.ok(talkMsgs[talkMsgs.length - 1].text.includes('-E2E-TAIL'))
    for (let i = 0; i < talkMsgs.length; i++) {
      assert.ok(talkMsgs[i].text.startsWith(`[${i + 1}/${talkMsgs.length}`), `chunk ${i + 1} out of order`)
    }
  } finally {
    srv.kill('SIGTERM')
    await new Promise((res) => srv.once('exit', res))
    fs.rmSync(H, { recursive: true, force: true })
    fs.rmSync(FB, { recursive: true, force: true })
  }
})
