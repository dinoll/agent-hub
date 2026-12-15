// Chunk 3a regression tests: hops reset fix, minimal /api/hello, spectator token auth, bind & Host allow-list, agy runner
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import * as R from '../room.mjs'
import { available } from '../tool-bridge.mjs'

const D = path.resolve(import.meta.dirname, '..')
const nap = (ms) => new Promise((k) => setTimeout(k, ms))

test('chatPost does not reset r.hops; owner chatTell still resets r.hops', () => {
  const r = R.newChat({
    who: [
      { name: '카맥 - x', machine: 'orca', orca: 'a' },
      { name: '이음 - y', machine: 'orca', orca: 'b' },
      { name: 'Claude - z', machine: 'tool' },
    ],
  })
  const [k, y, c] = r.people
  R.chatTell(r, '@카맥 시작')
  assert.equal(r.hops, 0)
  R.chatWaitFor(r, k)
  R.chatSay(r, k, '@이음 확인')
  assert.equal(r.hops, 1)
  R.chatWaitFor(r, y)
  R.chatSay(r, y, '@카맥 다시')
  assert.equal(r.hops, 2)

  // Plugin post must NOT reset r.hops to 0
  R.chatPost(r, c, '@카맥 참고')
  assert.equal(r.hops, 2)

  // wake: 'hops' still increments and caps at HOPS
  for (let i = 0; i < 10; i++) R.chatPost(r, c, '@카맥 또', { wake: 'hops' })
  assert.equal(r.hops, R.HOPS)

  // Owner tell still resets r.hops to 0
  R.chatTell(r, '@카맥 새 지시')
  assert.equal(r.hops, 0)
})

test('hello minimal payload, spectator token 403 enforcement, and Host allow-list', { timeout: 60000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-3a-'))
  const PORT = 48965
  const s = spawn('node', [path.join(D, 'server.mjs')], {
    env: {
      ...process.env,
      AGENTTALK_HOME: H,
      AGENTTALK_NO_OFFICE: '1',
      AGENTTALK_NO_AUTOUPDATE: '1',
      AGENTTALK_LOCAL_PEERS: 'python',
      AGENTTALK_PORT: String(PORT),
      AGENTTALK_BIND: '127.0.0.1',
      AGENTTALK_ALLOWED_HOSTS: `100.64.1.2:${PORT},testhost:${PORT}`,
    },
    stdio: 'ignore',
  })
  try {
    let hello = null
    for (let i = 0; i < 100; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/api/hello`)
        if (res.ok) { hello = await res.json(); break }
      } catch { await nap(100) }
    }
    assert.ok(hello, 'server did not start')
    assert.deepEqual(Object.keys(hello).sort(), ['app', 'version'])
    assert.equal(hello.app, 'agenttalk')
    assert.equal(hello.dir, undefined)
    assert.equal(hello.pid, undefined)

    // Verify spectator.token created with 48 hex chars and 0600 permissions
    const sf = path.join(H, 'spectator.token')
    assert.ok(fs.existsSync(sf))
    const st = fs.statSync(sf)
    assert.equal(st.mode & 0o777, 0o600)
    const spec = fs.readFileSync(sf, 'utf8').trim()
    const own = fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim()
    assert.match(spec, /^[0-9a-f]{48}$/)
    assert.notEqual(spec, own)

    // Host allow-list accepts configured Tailnet IP/hostname and rejects unknown Host
    // Use node:http because Fetch API silently strips forbidden Host header overrides.
    const reqWithHost = (host) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: PORT, path: '/api/hello', method: 'GET', headers: { Host: host } }, (res) => {
        res.resume(); res.on('end', () => resolve(res.statusCode))
      })
      req.on('error', reject); req.end()
    })
    assert.equal(await reqWithHost(`100.64.1.2:${PORT}`), 200)
    assert.equal(await reqWithHost(`testhost:${PORT}`), 200)
    assert.equal(await reqWithHost(`evil.example:${PORT}`), 403)

    const call = async (tok, method, p, body) => {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/${p}`, {
        method,
        headers: { 'x-agenttalk': tok, 'content-type': 'application/json' },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      return { status: r.status, j: await r.json().catch(() => ({})) }
    }

    // Create a room as owner
    const created = await call(own, 'POST', 'rooms', {
      kind: 'chat',
      title: 'Spectator Test',
      who: [{ machine: 'tool', name: 'Claude - test' }],
    })
    assert.equal(created.status, 200)
    const rid = created.j.id
    await call(own, 'POST', `rooms/${rid}/tell`, { text: 'hello room' })

    // Spectator CAN read GET /api/rooms and GET /api/rooms/<id>
    const listRes = await call(spec, 'GET', 'rooms')
    assert.equal(listRes.status, 200)
    assert.ok(listRes.j.rooms.some((r) => r.id === rid))

    const roomRes = await call(spec, 'GET', `rooms/${rid}`)
    assert.equal(roomRes.status, 200)
    assert.equal(roomRes.j.id, rid)
    assert.ok(roomRes.j.messages.some((m) => m.text === 'hello room'))
    assert.ok(roomRes.j.people.every((p) => p.token === undefined))

    // Spectator MUST receive 403 on every other endpoint
    const blocked = [
      ['POST', 'rooms', { kind: 'chat', who: [{ machine: 'tool', name: 'X' }] }],
      ['GET', 'peers', undefined],
      ['GET', 'setup', undefined],
      ['GET', 'desk', undefined],
      ['POST', 'rooms-order', { ids: [rid] }],
      ['POST', `rooms/${rid}/tell`, { text: 'nope' }],
      ['POST', `rooms/${rid}/post`, { text: 'nope' }],
      ['POST', `rooms/${rid}/say`, { text: 'nope' }],
      ['POST', `rooms/${rid}/delete`, {}],
      ['POST', `rooms/${rid}/pin`, { on: true }],
      ['POST', `rooms/${rid}/kick`, { pid: created.j.people[0].id }],
      ['POST', `rooms/${rid}/add`, { who: [{ machine: 'tool', name: 'Y' }] }],
      ['GET', `rooms/${rid}/wait`, undefined],
      ['POST', 'hello', {}],
    ]
    for (const [m, p, b] of blocked) {
      const res = await call(spec, m, p, b)
      assert.equal(res.status, 403, `expected 403 for spectator ${m} /api/${p}, got ${res.status}`)
    }
  } finally {
    s.kill()
    await nap(200)
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('tool-bridge registers agy runner when agy binary is installed', () => {
  const list = available()
  const agyBin = path.join(os.homedir(), '.local/bin/agy')
  if (fs.existsSync(agyBin)) {
    const entry = list.find((x) => x.tool === 'agy')
    assert.ok(entry, 'expected agy in tool-bridge available()')
    assert.equal(entry.harness, 'antigravity')
  }
})
