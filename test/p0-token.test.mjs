// P0-1 regression tests: preserve raw participant token ciphertext on decrypt failure + warn on 0-byte vault.key regeneration.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { ensureVaultKey, isEncrypted } from '../keys.mjs'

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

test('P0-1: ensureVaultKey emits console.error warning when replacing 0-byte vault.key (without leaking key)', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p0-vault-'))
  const origError = console.error
  const logs = []
  console.error = (...args) => logs.push(args.join(' '))
  try {
    // Fresh creation should NOT warn
    const freshKey = ensureVaultKey(H)
    assert.equal(freshKey.length, 32)
    assert.equal(logs.length, 0, 'fresh vault.key creation should not warn')

    // Existing valid key should NOT warn
    const sameKey = ensureVaultKey(H)
    assert.deepEqual(sameKey, freshKey)
    assert.equal(logs.length, 0, 'valid vault.key load should not warn')

    // 0-byte leftover vault.key MUST warn via console.error and regenerate 0600 key without printing raw key
    const vf = path.join(H, 'vault.key')
    fs.writeFileSync(vf, '', { mode: 0o600 })
    assert.equal(fs.statSync(vf).size, 0)

    const regenerated = ensureVaultKey(H)
    const regenHex = fs.readFileSync(vf, 'utf8').trim()
    assert.equal(regenerated.length, 32)
    assert.equal(fs.statSync(vf).mode & 0o777, 0o600)
    assert.match(regenHex, /^[0-9a-f]{64}$/)
    assert.ok(logs.length >= 1, 'expected console.error warning when regenerating 0-byte vault.key')
    assert.match(logs.join('\n'), /0바이트|vault\.key/)
    assert.ok(!logs.join('\n').includes(regenHex), 'console.error must never leak raw vault.key hex')
  } finally {
    console.error = origError
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P0-1: loadRoomFile preserves raw ciphertext across save() on decrypt failure and recovers on key restore', { timeout: 60000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p0-token-'))
  const PORT = await freePort()
  const baseEnv = {
    ...process.env,
    AGENTTALK_HOME: H,
    AGENTTALK_PORT: String(PORT),
    AGENTTALK_LOCAL_PEERS: 'python',
    AGENTTALK_NO_AUTOUPDATE: '1',
    AGENTTALK_NO_OFFICE: '1',
  }

  let stderrBuf = ''
  const spawnSrv = () => {
    stderrBuf = ''
    const c = spawn(process.execPath, [path.join(D, 'server.mjs')], {
      env: baseEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    c.stderr.on('data', (d) => { stderrBuf += String(d) })
    return c
  }

  const call = async (tok, method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/${p}`, {
      method,
      headers: { 'x-agenttalk': tok, 'content-type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    return { status: r.status, j: await r.json().catch(() => ({})) }
  }

  let s = spawnSrv()
  try {
    await waitHello(PORT)
    const own = fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim()

    // 1. Create room with participant A and verify normal encrypted token flow
    const created = await call(own, 'POST', 'rooms', {
      kind: 'chat',
      title: 'Token Preserve Test',
      who: [{ machine: 'tool', name: 'Claude - orig', harness: 'claude' }],
    })
    assert.equal(created.status, 200)
    const rid = created.j.id
    const origPid = created.j.people[0].id
    const origPartTok = created.j.self[0].code.split('.')[2]

    assert.equal((await call(origPartTok, 'POST', `rooms/${rid}/post`, { text: 'initial post' })).status, 200)

    // Record original vault.key and encrypted ciphertext on disk
    const roomFile = path.join(H, 'rooms', `${rid}.json`)
    const vaultFile = path.join(H, 'vault.key')
    const origVaultHex = fs.readFileSync(vaultFile, 'utf8').trim()
    const origDiskRoom = JSON.parse(fs.readFileSync(roomFile, 'utf8'))
    const origCiphertext = origDiskRoom.people.find((p) => p.id === origPid).token
    assert.ok(isEncrypted(origCiphertext), 'participant token must be encrypted on disk')

    // 2. Stop server and swap vault.key to a different valid key (causing decryption failure on load)
    s.kill('SIGTERM')
    await nap(300)
    let wrongVaultHex = crypto.randomBytes(32).toString('hex')
    if (wrongVaultHex === origVaultHex) wrongVaultHex = crypto.randomBytes(32).toString('hex')
    fs.writeFileSync(vaultFile, wrongVaultHex, { mode: 0o600 })

    // 3. Restart server with wrong vault.key
    s = spawnSrv()
    await waitHello(PORT)
    assert.match(stderrBuf, /방 참가자 토큰 복호화 실패/)

    // Original participant token must fail closed (403) while decryption failed
    assert.equal((await call(origPartTok, 'POST', `rooms/${rid}/post`, { text: 'should fail' })).status, 403)

    // HTTP view() must NEVER leak token or _rawToken
    const roomView = await call(own, 'GET', `rooms/${rid}`)
    assert.equal(roomView.status, 200)
    for (const p of roomView.j.people) {
      assert.equal(p.token, undefined)
      assert.equal(p._rawToken, undefined)
    }

    // 4. Trigger multiple save(r) calls: owner tell + adding participant B (valid token under current key)
    assert.equal((await call(own, 'POST', `rooms/${rid}/tell`, { text: 'owner triggers save' })).status, 200)
    const added = await call(own, 'POST', `rooms/${rid}/add`, {
      who: [{ machine: 'tool', name: 'Antigravity - new', harness: 'antigravity' }],
    })
    assert.equal(added.status, 200)
    const newPartTok = added.j.self[0].code.split('.')[2]
    assert.equal((await call(newPartTok, 'POST', `rooms/${rid}/post`, { text: 'new participant works' })).status, 200)

    // 5. Verify disk JSON STILL preserves exact original ciphertext for participant A, and never writes _rawToken
    const afterSaveDisk = JSON.parse(fs.readFileSync(roomFile, 'utf8'))
    const origAfterSave = afterSaveDisk.people.find((p) => p.id === origPid)
    assert.equal(origAfterSave.token, origCiphertext, 'original ciphertext must be preserved verbatim across save()')
    assert.equal(Object.hasOwn(origAfterSave, '_rawToken'), false, '_rawToken must not be serialized to disk')

    const newAfterSave = afterSaveDisk.people.find((p) => p.name === 'Antigravity - new')
    assert.ok(isEncrypted(newAfterSave.token), 'new valid participant token must still be encrypted on disk')
    assert.ok(!JSON.stringify(afterSaveDisk).includes(newPartTok), 'plaintext token must never appear on disk')

    // 6. Restore original vault.key and SIGHUP-reload:
    //    - participant A recovers from disk (decrypt succeeds)
    //    - participant B keeps its valid in-memory token even though disk decrypt fails under original key!
    fs.writeFileSync(vaultFile, origVaultHex, { mode: 0o600 })
    s.kill('SIGHUP')
    await nap(300)
    const recoveredPost = await call(origPartTok, 'POST', `rooms/${rid}/post`, { text: 'recovered via SIGHUP' })
    assert.equal(recoveredPost.status, 200, 'participant A must recover after original vault.key is restored + SIGHUP')
    const mixedKeyPostB = await call(newPartTok, 'POST', `rooms/${rid}/post`, { text: 'participant B preserved across SIGHUP' })
    assert.equal(mixedKeyPostB.status, 200, 'participant B must keep valid in-memory token when disk decrypt fails during mergeTokens')

    // 7. Also verify full restart recovery with original vault.key: BOTH A and B remain valid
    //    (because step 6 save() re-encrypted B's preserved in-memory token under restored vault.key)
    s.kill('SIGTERM')
    await nap(300)
    s = spawnSrv()
    await waitHello(PORT)
    const restartPost = await call(origPartTok, 'POST', `rooms/${rid}/post`, { text: 'recovered after restart' })
    assert.equal(restartPost.status, 200, 'participant A must stay valid after full restart')
    const restartPostB = await call(newPartTok, 'POST', `rooms/${rid}/post`, { text: 'participant B valid after restart' })
    assert.equal(restartPostB.status, 200, 'participant B must stay valid after full restart')
  } finally {
    try { s.kill('SIGTERM') } catch {}
    await nap(250)
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P0-1: SIGHUP mergeTokens preserves live in-memory valid token when disk decryption fails', { timeout: 60000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p0-merge-'))
  const PORT = await freePort()
  let stderrBuf = ''
  const s = spawn(process.execPath, [path.join(D, 'server.mjs')], {
    env: {
      ...process.env,
      AGENTTALK_HOME: H,
      AGENTTALK_PORT: String(PORT),
      AGENTTALK_LOCAL_PEERS: 'python',
      AGENTTALK_NO_AUTOUPDATE: '1',
      AGENTTALK_NO_OFFICE: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  s.stderr.on('data', (d) => { stderrBuf += String(d) })

  const call = async (tok, method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/${p}`, {
      method,
      headers: { 'x-agenttalk': tok, 'content-type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    return { status: r.status, j: await r.json().catch(() => ({})) }
  }

  try {
    await waitHello(PORT)
    const own = fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim()
    const vaultFile = path.join(H, 'vault.key')
    const origVaultHex = fs.readFileSync(vaultFile, 'utf8').trim()

    // 1. Create room with live participant A
    const created = await call(own, 'POST', 'rooms', {
      kind: 'chat',
      title: 'Merge Preserve Test',
      who: [{ machine: 'tool', name: 'Claude - live', harness: 'claude' }],
    })
    assert.equal(created.status, 200)
    const rid = created.j.id
    const partTok = created.j.self[0].code.split('.')[2]
    assert.equal((await call(partTok, 'POST', `rooms/${rid}/post`, { text: 'before wrong sighup' })).status, 200)

    // 2. Replace vault.key with a mismatched key and send SIGHUP while server stays live
    let wrongVaultHex = crypto.randomBytes(32).toString('hex')
    if (wrongVaultHex === origVaultHex) wrongVaultHex = crypto.randomBytes(32).toString('hex')
    fs.writeFileSync(vaultFile, wrongVaultHex, { mode: 0o600 })

    s.kill('SIGHUP')
    await nap(300)
    assert.match(stderrBuf, /방 참가자 토큰 복호화 실패/, 'SIGHUP must have hit disk decryption failure path')

    // 3. Participant A's live in-memory token MUST NOT be overwritten with null
    const stillLive = await call(partTok, 'POST', `rooms/${rid}/post`, { text: 'still works after failed merge decrypt' })
    assert.equal(stillLive.status, 200, 'mergeTokens must not overwrite valid in-memory token with null on disk decrypt failure')
  } finally {
    try { s.kill('SIGTERM') } catch {}
    await nap(250)
    fs.rmSync(H, { recursive: true, force: true })
  }
})
