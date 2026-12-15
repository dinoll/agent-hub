// Tests for key expiry metadata, AES-256-GCM participant/seat encryption, and key rotation (`hub rotate`).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import {
  DEFAULT_TTL_DAYS,
  ENC_PREFIX,
  decryptSecret,
  encryptSecret,
  ensureVaultKey,
  fingerprint,
  inspectKeyStatus,
  isEncrypted,
  migrateLegacySeats,
  readEncryptedSeats,
  roomTokenAad,
  seatCodeAad,
  writeEncryptedSeats,
} from '../keys.mjs'
import { rotateHub } from '../rotate.mjs'

const D = path.resolve(import.meta.dirname, '..')
const nap = (ms) => new Promise((k) => setTimeout(k, ms))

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

function killIfAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return
  try { process.kill(pid, 'SIGTERM') } catch {}
}

test('AES-256-GCM vault key, ciphertext tamper rejection, and seat file round-trip', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-vault-'))
  try {
    const k1 = ensureVaultKey(H)
    const k2 = ensureVaultKey(H)
    assert.equal(k1.length, 32)
    assert.deepEqual(k1, k2)

    const vf = path.join(H, 'vault.key')
    assert.equal(fs.statSync(vf).mode & 0o777, 0o600)
    assert.match(fs.readFileSync(vf, 'utf8').trim(), /^[0-9a-f]{64}$/)

    // Encrypt/decrypt round-trip + unique IVs
    const secret = '48710.3619a782.0123456789abcdef0123456789abcdef'
    const aad = seatCodeAad('3619a782', 'Claude Code - htch-runtime')
    const c1 = encryptSecret(secret, k1, aad)
    const c2 = encryptSecret(secret, k1, aad)
    assert.ok(isEncrypted(c1))
    assert.notEqual(c1, c2, 'random IVs must produce distinct ciphertexts')
    assert.equal(decryptSecret(c1, k1, aad), secret)
    assert.equal(decryptSecret(c2, k1, aad), secret)

    // Wrong AAD or tampered ciphertext must fail GCM auth
    assert.throws(() => decryptSecret(c1, k1, seatCodeAad('other', 'Claude Code - htch-runtime')))
    const parts = c1.slice(ENC_PREFIX.length).split('.')
    const badCt = parts[2].slice(0, -2) + (parts[2].endsWith('AA') ? 'BB' : 'AA')
    assert.throws(() => decryptSecret(`${ENC_PREFIX}${parts[0]}.${parts[1]}.${badCt}`, k1, aad))

    // Seat file round-trip: encrypted on disk, plaintext never written
    const sf = path.join(H, 'plugin-seats-claude.json')
    const plain = { '3619a782': { 'Claude Code - htch-runtime': secret } }
    writeEncryptedSeats(H, sf, plain, k1)
    assert.equal(fs.statSync(sf).mode & 0o777, 0o600)
    const rawText = fs.readFileSync(sf, 'utf8')
    assert.ok(!rawText.includes(secret), 'plaintext seat code must not appear on disk')
    const rawJson = JSON.parse(rawText)
    assert.ok(isEncrypted(rawJson['3619a782']['Claude Code - htch-runtime']))
    assert.deepEqual(readEncryptedSeats(H, sf, k1), plain)

    // Legacy plaintext seat file migration
    const legacySf = path.join(H, 'plugin-seats-terminal.json')
    const legacyCode = '48710.3619a782.fedcba9876543210fedcba9876543210'
    fs.writeFileSync(legacySf, JSON.stringify({ '3619a782': { '터미널 - test': legacyCode } }), { mode: 0o600 })
    assert.equal(migrateLegacySeats(H, k1), 1)
    assert.ok(!fs.readFileSync(legacySf, 'utf8').includes(legacyCode))
    assert.deepEqual(readEncryptedSeats(H, legacySf, k1), { '3619a782': { '터미널 - test': legacyCode } })
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('expired owner, spectator, and plugin keys are rejected with 403 (and stay expired across restart)', { timeout: 60000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-exp-'))
  const PORT = 48967
  const spawnSrv = () => spawn(process.execPath, [path.join(D, 'server.mjs')], {
    env: { ...process.env, AGENTTALK_HOME: H, AGENTTALK_PORT: String(PORT), AGENTTALK_LOCAL_PEERS: 'python', AGENTTALK_NO_AUTOUPDATE: '1' },
    stdio: 'ignore',
  })
  let s = spawnSrv()
  try {
    const hello = await waitHello(PORT)
    assert.deepEqual(Object.keys(hello).sort(), ['app', 'version'])

    // Verify metadata files exist with 0600 permissions, default 90d TTL, and no raw token leakage
    for (const kind of ['owner', 'spectator', 'plugin']) {
      const tf = path.join(H, `${kind}.token`)
      const mf = path.join(H, `${kind}.token.meta.json`)
      assert.equal(fs.statSync(tf).mode & 0o777, 0o600)
      assert.equal(fs.statSync(mf).mode & 0o777, 0o600)
      const tok = fs.readFileSync(tf, 'utf8').trim()
      const metaRaw = fs.readFileSync(mf, 'utf8')
      assert.ok(!metaRaw.includes(tok), `${kind}.token.meta.json must not contain raw token`)
      const meta = JSON.parse(metaRaw)
      assert.equal(meta.kind, kind)
      assert.equal(meta.ttlDays, DEFAULT_TTL_DAYS)
      assert.equal(meta.fingerprint, fingerprint(tok))
      assert.ok(meta.expiresAt > meta.issuedAt)
    }

    const req = async (tok, p = 'rooms') => {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/${p}`, { headers: { 'x-agenttalk': tok } })
      return { status: r.status, j: await r.json().catch(() => ({})) }
    }

    const own = fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim()
    const spec = fs.readFileSync(path.join(H, 'spectator.token'), 'utf8').trim()
    const plug = fs.readFileSync(path.join(H, 'plugin.token'), 'utf8').trim()

    assert.equal((await req(own)).status, 200)
    assert.equal((await req(spec)).status, 200)
    assert.equal((await req(plug)).status, 200)

    // Expire each key via its .meta.json and verify immediate 403 with code 'key_expired'
    const expireMeta = (kind) => {
      const mf = path.join(H, `${kind}.token.meta.json`)
      const meta = JSON.parse(fs.readFileSync(mf, 'utf8'))
      meta.expiresAt = Date.now() - 5000
      meta.expiresAtIso = new Date(meta.expiresAt).toISOString()
      fs.writeFileSync(mf, JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 })
      // Bump mtime explicitly in case filesystem mtime granularity is coarse
      const future = (Date.now() + 2000) / 1000
      fs.utimesSync(mf, future, future)
    }

    expireMeta('spectator')
    const specRes = await req(spec)
    assert.equal(specRes.status, 403)
    assert.equal(specRes.j.code, 'key_expired')

    expireMeta('plugin')
    const plugRes = await req(plug)
    assert.equal(plugRes.status, 403)
    assert.equal(plugRes.j.code, 'key_expired')

    expireMeta('owner')
    const ownRes = await req(own)
    assert.equal(ownRes.status, 403)
    assert.equal(ownRes.j.code, 'key_expired')

    // /api/hello must still work without auth
    const h2 = await fetch(`http://127.0.0.1:${PORT}/api/hello`)
    assert.equal(h2.status, 200)

    // Restarting server must NOT silently renew expired keys
    s.kill('SIGTERM')
    await nap(300)
    s = spawnSrv()
    await waitHello(PORT)
    assert.equal((await req(own)).status, 403)
    assert.equal((await req(spec)).status, 403)
    assert.equal((await req(plug)).status, 403)

    // inspectKeyStatus must report expired=true without leaking raw tokens
    const status = inspectKeyStatus(H)
    assert.equal(status.keys.owner.expired, true)
    assert.equal(status.keys.spectator.expired, true)
    assert.equal(status.keys.plugin.expired, true)
    const statusStr = JSON.stringify(status)
    assert.ok(!statusStr.includes(own) && !statusStr.includes(spec) && !statusStr.includes(plug))
  } finally {
    s.kill('SIGTERM')
    await nap(250)
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('rotation reloads keys, reissues/encrypts participant tokens & seats, rejects old tokens, and keeps MCP working', { timeout: 60000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-rot-'))
  const PORT = 48968
  fs.writeFileSync(path.join(H, 'config.json'), JSON.stringify({ app: D, owner: '테스터', machines: [] }))
  const envBase = {
    ...process.env,
    AGENTTALK_HOME: H,
    AGENTTALK_PORT: String(PORT),
    AGENTTALK_LOCAL_PEERS: 'python',
    AGENTTALK_NO_AUTOUPDATE: '1',
    AIGIT_CLIENT: 'claude',
    AIGIT_AS: 'rot-test',
  }
  const s = spawn(process.execPath, [path.join(D, 'server.mjs')], { env: envBase, stdio: 'ignore' })
  let spawnedRestartPid = null
  try {
    await waitHello(PORT)
    const oldOwn = fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim()
    const oldSpec = fs.readFileSync(path.join(H, 'spectator.token'), 'utf8').trim()
    const oldPlug = fs.readFileSync(path.join(H, 'plugin.token'), 'utf8').trim()

    // Open a room and post via MCP CLI call
    const openRun = spawnSync(process.execPath, [
      path.join(D, 'mcp.mjs'),
      'call',
      'aigit_open',
      JSON.stringify({ agents: [], title: 'Rotation Test Room', message: 'before rotation' }),
    ], { env: envBase, encoding: 'utf8' })
    assert.equal(openRun.status, 0, openRun.stderr)
    const ridMatch = openRun.stdout.match(/방을 열었습니다: ([0-9a-f]+)/)
    assert.ok(ridMatch, `unexpected aigit_open output: ${openRun.stdout}`)
    const rid = ridMatch[1]

    // Verify room JSON on disk encrypts people[].token and seat file encrypts code
    const vaultKey = ensureVaultKey(H)
    const roomFile = path.join(H, 'rooms', `${rid}.json`)
    const diskRoomBefore = JSON.parse(fs.readFileSync(roomFile, 'utf8'))
    assert.equal(diskRoomBefore.people.length, 1)
    assert.ok(isEncrypted(diskRoomBefore.people[0].token), 'room people[].token must be encrypted on disk')
    const oldPartToken = decryptSecret(diskRoomBefore.people[0].token, vaultKey, roomTokenAad(rid, diskRoomBefore.people[0].id))
    assert.match(oldPartToken, /^[0-9a-f]{32}$/)
    assert.ok(!fs.readFileSync(roomFile, 'utf8').includes(oldPartToken), 'raw participant token must not appear on disk')

    const seatPath = path.join(H, 'plugin-seats-claude.json')
    assert.ok(fs.existsSync(seatPath))
    const rawSeatText = fs.readFileSync(seatPath, 'utf8')
    assert.ok(!rawSeatText.includes(oldPartToken), 'raw seat token must not appear on disk')
    const seatsBefore = readEncryptedSeats(H, seatPath, vaultKey)
    assert.equal(seatsBefore[rid]['Claude Code - rot-test'], `${PORT}.${rid}.${oldPartToken}`)

    // 1) Hot-reload rotation via SIGHUP (`mode: 'reload'`)
    const rot1 = await rotateHub({ home: H, port: PORT, dir: D, mode: 'reload' })
    assert.equal(rot1.serverAction, 'reloaded')
    assert.equal(rot1.participants.roomsRotated, 1)
    assert.equal(rot1.participants.participantsRotated, 1)

    const newOwn = fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim()
    const newSpec = fs.readFileSync(path.join(H, 'spectator.token'), 'utf8').trim()
    const newPlug = fs.readFileSync(path.join(H, 'plugin.token'), 'utf8').trim()
    assert.notEqual(newOwn, oldOwn)
    assert.notEqual(newSpec, oldSpec)
    assert.notEqual(newPlug, oldPlug)

    // Summary must NEVER contain any raw token
    const rot1Str = JSON.stringify(rot1)
    for (const secret of [oldOwn, oldSpec, oldPlug, newOwn, newSpec, newPlug, oldPartToken]) {
      assert.ok(!rot1Str.includes(secret), 'rotation summary must never contain raw tokens')
    }

    // Old keys and old participant token must be rejected with 403
    for (const oldTok of [oldOwn, oldSpec, oldPlug]) {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/rooms`, { headers: { 'x-agenttalk': oldTok } })
      assert.equal(r.status, 403)
    }
    const oldPartPost = await fetch(`http://127.0.0.1:${PORT}/api/rooms/${rid}/post`, {
      method: 'POST',
      headers: { 'x-agenttalk': oldPartToken, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'should fail' }),
    })
    assert.equal(oldPartPost.status, 403, 'old participant token must be rejected after rotation')

    // New participant token must differ and be encrypted on disk
    const diskRoomAfter = JSON.parse(fs.readFileSync(roomFile, 'utf8'))
    assert.ok(isEncrypted(diskRoomAfter.people[0].token))
    const newPartToken = decryptSecret(diskRoomAfter.people[0].token, vaultKey, roomTokenAad(rid, diskRoomAfter.people[0].id))
    assert.notEqual(newPartToken, oldPartToken)

    // MCP aigit_say must continue working seamlessly without re-joining
    const say1 = spawnSync(process.execPath, [
      path.join(D, 'mcp.mjs'),
      'call',
      'aigit_say',
      JSON.stringify({ room: rid, text: 'after reload rotation' }),
    ], { env: envBase, encoding: 'utf8' })
    assert.equal(say1.status, 0, say1.stderr)
    assert.match(say1.stdout, /올렸습니다/)

    // 2) Seat recovery test + full CLI restart rotation (`aigit.mjs rotate`)
    // Wipe seat file to simulate lost/broken seat, then run `aigit.mjs rotate --seats-only --reload`
    fs.writeFileSync(seatPath, '{}', { mode: 0o600 })
    const recoverRun = spawnSync(process.execPath, [
      path.join(D, 'aigit.mjs'),
      'rotate',
      '--seats-only',
      '--reload',
    ], { env: envBase, encoding: 'utf8' })
    assert.equal(recoverRun.status, 0, recoverRun.stderr)

    const say2 = spawnSync(process.execPath, [
      path.join(D, 'mcp.mjs'),
      'call',
      'aigit_say',
      JSON.stringify({ room: rid, text: 'after seat recovery' }),
    ], { env: envBase, encoding: 'utf8' })
    assert.equal(say2.status, 0, say2.stderr)

    // 3) Full stop+start restart rotation via CLI `aigit.mjs rotate`
    const fullRot = spawnSync(process.execPath, [
      path.join(D, 'aigit.mjs'),
      'rotate',
    ], { env: envBase, encoding: 'utf8' })
    assert.equal(fullRot.status, 0, fullRot.stderr)
    assert.match(fullRot.stdout, /회전 완료 \(mode=restart, server=restarted/)
    const finalOwn = fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim()
    assert.notEqual(finalOwn, newOwn)
    assert.ok(!fullRot.stdout.includes(finalOwn), 'CLI rotate stdout must never print raw token')
    spawnedRestartPid = Number(fs.readFileSync(path.join(H, 'server.pid'), 'utf8').trim())
    // Let the event loop drain closed keep-alive sockets from the pre-restart server.
    await nap(50)

    // Previous owner token must now return 403, new owner token returns 200 with all messages preserved
    assert.equal((await fetch(`http://127.0.0.1:${PORT}/api/rooms`, { headers: { 'x-agenttalk': newOwn } })).status, 403)
    const roomView = await (await fetch(`http://127.0.0.1:${PORT}/api/rooms/${rid}`, { headers: { 'x-agenttalk': finalOwn } })).json()
    const texts = roomView.messages.filter((m) => m.kind === 'talk').map((m) => m.text)
    assert.deepEqual(texts, ['before rotation', 'after reload rotation', 'after seat recovery'])
  } finally {
    s.kill('SIGTERM')
    killIfAlive(spawnedRestartPid)
    try {
      const pid = Number(fs.readFileSync(path.join(H, 'server.pid'), 'utf8').trim())
      killIfAlive(pid)
    } catch {}
    await nap(300)
    fs.rmSync(H, { recursive: true, force: true })
  }
})
