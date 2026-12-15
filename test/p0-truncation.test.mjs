// P0-2 regression tests: tool-bridge MAX_OUT <= room MAX (6000), overflow artifact persistence (0600), and zero silent loss.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import * as R from '../room.mjs'
import { MAX_OUT, formatToolOutput } from '../tool-bridge.mjs'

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

test('P0-2: MAX_OUT matches room MAX (6000) and boundary lengths 6000..20000 never exceed MAX or silently drop', () => {
  assert.ok(MAX_OUT <= R.MAX, `MAX_OUT (${MAX_OUT}) must be <= room MAX (${R.MAX})`)
  assert.equal(MAX_OUT, R.MAX)

  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p0-trunc-'))
  try {
    // 1. Exact 6000 chars: NOT truncated, no artifact created, accepted by room.post()
    const exact6000 = 'A'.repeat(R.MAX)
    const resExact = formatToolOutput(exact6000, { home: H, roomId: 'room1234', tool: 'claude' })
    assert.equal(resExact.truncated, false)
    assert.equal(resExact.artifactPath, null)
    assert.equal(resExact.text, exact6000)
    assert.equal(fs.existsSync(path.join(H, 'artifacts')), false)

    const r = R.newChat({ who: [{ name: 'Claude Code', machine: 'tool' }] })
    R.post(r, 'Claude Code', resExact.text)
    assert.equal(r.messages.length, 1)

    // 2. Overflow lengths including the former 6001..7000 silent-drop zone and 20000 chars
    for (const len of [6001, 6500, 7000, 20000]) {
      const body = `HEADER-${len}-` + '가나다라1234'.repeat(Math.ceil(len / 8))
      const exactBody = body.slice(0, len)
      assert.equal(exactBody.length, len)

      const res = formatToolOutput(exactBody, { home: H, roomId: 'room1234', tool: 'agy', now: 1765782000000 + len })
      assert.equal(res.truncated, true, `length ${len} must be truncated`)
      assert.ok(res.text.length <= R.MAX, `formatted length ${res.text.length} must be <= ${R.MAX} for input ${len}`)
      assert.ok(res.text.includes('…'), `formatted text must include ellipsis for input ${len}`)
      assert.ok(res.artifactPath, `artifactPath must be returned for input ${len}`)
      assert.ok(res.text.includes(res.artifactPath), 'room message must include artifact pointer path')

      // Artifact location, permissions (0700 dirs, 0600 file), and exact full content preservation
      const expectedDir = path.join(H, 'artifacts', 'room1234')
      assert.equal(path.dirname(res.artifactPath), expectedDir)
      assert.match(path.basename(res.artifactPath), /^agy-\d{8}-\d{6}-\d{3}(?:-[0-9a-f]{4})?\.md$/)
      assert.equal(fs.statSync(path.join(H, 'artifacts')).mode & 0o777, 0o700)
      assert.equal(fs.statSync(expectedDir).mode & 0o777, 0o700)
      assert.equal(fs.statSync(res.artifactPath).mode & 0o777, 0o600)
      assert.equal(fs.readFileSync(res.artifactPath, 'utf8'), exactBody, 'artifact must preserve 100% of original text')

      // room.mjs post() MUST accept the formatted message without throwing
      assert.doesNotThrow(() => R.post(r, 'Antigravity', res.text))
    }

    // 3. Same-millisecond rapid calls must not overwrite each other
    const fixedNow = 1765782111000
    const a1 = formatToolOutput('X'.repeat(6500), { home: H, roomId: 'room1234', tool: 'codex', now: fixedNow })
    const a2 = formatToolOutput('Y'.repeat(6500), { home: H, roomId: 'room1234', tool: 'codex', now: fixedNow })
    assert.notEqual(a1.artifactPath, a2.artifactPath)
    assert.equal(fs.readFileSync(a1.artifactPath, 'utf8'), 'X'.repeat(6500))
    assert.equal(fs.readFileSync(a2.artifactPath, 'utf8'), 'Y'.repeat(6500))
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P0-2: path traversal sanitization and graceful fallback when artifact save fails', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p0-trunc-edge-'))
  try {
    // Path traversal segments must stay confined inside <H>/artifacts/
    const trav = formatToolOutput('Z'.repeat(6200), { home: H, roomId: '../../etc', tool: '../bad/tool' })
    assert.ok(trav.artifactPath)
    const rel = path.relative(path.join(H, 'artifacts'), trav.artifactPath)
    assert.ok(!rel.startsWith('..') && !path.isAbsolute(rel), `artifact escaped artifacts dir: ${trav.artifactPath}`)
    assert.ok(trav.text.length <= R.MAX)

    // Block artifact directory with a regular file to force write failure even as root
    const H2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p0-trunc-fail-'))
    try {
      fs.writeFileSync(path.join(H2, 'artifacts'), 'blocker', { mode: 0o600 })
      const fallback = formatToolOutput('W'.repeat(6500), { home: H2, roomId: 'room9999', tool: 'gemini' })
      assert.equal(fallback.truncated, true)
      assert.equal(fallback.artifactPath, null)
      assert.ok(fallback.text.length <= R.MAX, 'fallback text must still fit within room MAX')
      assert.ok(fallback.text.includes('…'))

      const r = R.newChat({ who: [{ name: 'Gemini CLI', machine: 'tool' }] })
      assert.doesNotThrow(() => R.post(r, 'Gemini CLI', fallback.text))
    } finally {
      fs.rmSync(H2, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P0-2 E2E: server accepts formatted 6500-char tool response via HTTP without 400 drop', { timeout: 60000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p0-trunc-e2e-'))
  const PORT = await freePort()
  const s = spawn(process.execPath, [path.join(D, 'server.mjs')], {
    env: {
      ...process.env,
      AGENTTALK_HOME: H,
      AGENTTALK_PORT: String(PORT),
      AGENTTALK_LOCAL_PEERS: 'python',
      AGENTTALK_NO_AUTOUPDATE: '1',
      AGENTTALK_NO_OFFICE: '1',
    },
    stdio: 'ignore',
  })
  try {
    await waitHello(PORT)
    const own = fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim()
    const call = async (tok, method, p, body) => {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/${p}`, {
        method,
        headers: { 'x-agenttalk': tok, 'content-type': 'application/json' },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      return { status: r.status, j: await r.json().catch(() => ({})) }
    }

    const created = await call(own, 'POST', 'rooms', {
      kind: 'chat',
      title: 'Truncation E2E',
      who: [{ machine: 'tool', name: 'Antigravity - e2e', harness: 'antigravity' }],
    })
    assert.equal(created.status, 200)
    const rid = created.j.id
    const seatTok = created.j.self[0].code.split('.')[2]

    // Raw 6500-char post is rejected by server/room.mjs with 400 (demonstrating the bug)
    const raw6500 = 'M'.repeat(6500)
    const rawRes = await call(seatTok, 'POST', `rooms/${rid}/post`, { text: raw6500 })
    assert.equal(rawRes.status, 400)

    // Formatted output via formatToolOutput succeeds with 200 and stores 0600 artifact
    const formatted = formatToolOutput(raw6500, { home: H, roomId: rid, tool: 'agy' })
    const okRes = await call(seatTok, 'POST', `rooms/${rid}/post`, { text: formatted.text })
    assert.equal(okRes.status, 200)

    const room = await call(own, 'GET', `rooms/${rid}`)
    const msg = room.j.messages.find((m) => m.from === 'Antigravity - e2e')
    assert.ok(msg, 'formatted message must be posted in the room')
    assert.ok(msg.text.length <= R.MAX)
    assert.ok(msg.text.includes(formatted.artifactPath))
    assert.equal(fs.readFileSync(formatted.artifactPath, 'utf8'), raw6500)
  } finally {
    try { s.kill('SIGTERM') } catch {}
    await nap(250)
    fs.rmSync(H, { recursive: true, force: true })
  }
})
