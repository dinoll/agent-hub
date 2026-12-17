// P2 Package A regression tests: R1/nit1, R2, R3, R4, N2, N5/#9, nit2, nit3, nit4, nit5, nit6, nit7.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  atomicWrite0600,
  decryptSecret,
  encryptSecret,
  ensureVaultKey,
  pruneCorruptSeatBackups,
  pruneVaultBackups,
  readEncryptedSeats,
  roomTokenAad,
  rotateParticipantsAndSeats,
  rotateVaultKey,
  seatCodeAad,
  vaultKeyPath,
  writeEncryptedSeats,
} from '../keys.mjs'
import { rotateHub } from '../rotate.mjs'
import {
  acquireLock,
  bumpRotationEpoch,
  keepSeatAsync,
  keepSeatWithRecovery,
  readRotationEpoch,
  rotateEpochPath,
  seatsLockPath,
} from '../seat-lock.mjs'

const D = path.resolve(import.meta.dirname, '..')
const tmpHome = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

function listVaultBackups(home) {
  return fs.readdirSync(home).filter((n) => /^vault\.key\.\d+\.\d+\.[0-9a-f]+\.bak$/.test(n))
}

function listCorruptSeatBackups(home, harness = 'codex') {
  const re = new RegExp(`^plugin-seats-${harness}\\.json\\.corrupt\\.\\d+\\.\\d+\\.[0-9a-f]+$`)
  return fs.readdirSync(home).filter((n) => re.test(n))
}

function makeRoom(id, people, keyBuf) {
  return {
    id,
    title: `Room ${id}`,
    people: people.map((p) => ({
      ...p,
      token: encryptSecret(p.plainToken, keyBuf, roomTokenAad(id, p.id)),
    })),
    messages: [],
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => resolve(p))
    })
    s.on('error', reject)
  })
}

test('R3 + N5/#9: atomicWrite0600 fsyncs tmp file and parent dir, and cleans up .tmp on rename failure', () => {
  const H = tmpHome('agenthub-p2-atomic-')
  try {
    const target = path.join(H, 'sample.txt')
    const origFsync = fs.fsyncSync
    let fsyncCalls = 0
    fs.fsyncSync = (...args) => {
      fsyncCalls++
      return origFsync(...args)
    }
    try {
      atomicWrite0600(target, 'hello-fsync')
    } finally {
      fs.fsyncSync = origFsync
    }
    assert.equal(fs.readFileSync(target, 'utf8'), 'hello-fsync')
    assert.equal(fs.statSync(target).mode & 0o777, 0o600)
    assert.ok(fsyncCalls >= 2, `expected at least 2 fsyncSync calls (tmp + dir), got ${fsyncCalls}`)

    // R3: renameSync failure must remove .tmp file and rethrow
    const dirTarget = path.join(H, 'is-a-dir')
    fs.mkdirSync(dirTarget, { mode: 0o700 })
    assert.throws(() => atomicWrite0600(dirTarget, 'will-fail'))
    const leftovers = fs.readdirSync(H).filter((n) => n.endsWith('.tmp'))
    assert.equal(leftovers.length, 0, `expected no leftover .tmp files, found: ${leftovers.join(', ')}`)
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('R1/nit1: failure on first room write restores old vault.key because wroteAnyRoomOrSeat is set after write', async () => {
  const H = tmpHome('agenthub-p2-r1-')
  const origRename = fs.renameSync
  try {
    const roomsDir = path.join(H, 'rooms')
    fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })
    const oldKey = ensureVaultKey(H)
    const oldKeyRaw = fs.readFileSync(vaultKeyPath(H), 'utf8')

    const roomA = makeRoom('room-a', [
      { id: 'p1', name: 'alice', machine: 'tool', harness: 'codex', state: 'active', plainToken: 'deadbeef000000000000000000000101' },
    ], oldKey)
    const roomAPath = path.join(roomsDir, 'room-a.json')
    const roomABefore = JSON.stringify(roomA)
    fs.writeFileSync(roomAPath, roomABefore, { mode: 0o600 })

    fs.renameSync = (src, dst) => {
      if (dst === roomAPath) throw Object.assign(new Error('injected first-room rename failure'), { code: 'EIO' })
      return origRename(src, dst)
    }

    await assert.rejects(
      () => rotateHub({ home: H, port: 48710, dir: D, mode: 'disk', rekeyVault: true }),
      /injected first-room rename failure/,
    )

    // vault.key must be restored to oldKeyRaw
    assert.equal(fs.readFileSync(vaultKeyPath(H), 'utf8'), oldKeyRaw)
    assert.equal(fs.readFileSync(roomAPath, 'utf8'), roomABefore)
    assert.equal(listVaultBackups(H).length, 1, 'backup must be kept on failure')
  } finally {
    fs.renameSync = origRename
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('nit2: failure on second room write does NOT restore old vault.key so first written room stays decryptable', async () => {
  const H = tmpHome('agenthub-p2-nit2-')
  const origRename = fs.renameSync
  try {
    const roomsDir = path.join(H, 'rooms')
    fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })
    const oldKey = ensureVaultKey(H)
    const oldKeyRaw = fs.readFileSync(vaultKeyPath(H), 'utf8')

    const roomA = makeRoom('room-a', [
      { id: 'p1', name: 'alice', machine: 'human', state: 'active', plainToken: 'deadbeef000000000000000000000201' },
    ], oldKey)
    const roomB = makeRoom('room-b', [
      { id: 'p2', name: 'bob', machine: 'human', state: 'active', plainToken: 'deadbeef000000000000000000000202' },
    ], oldKey)
    const roomAPath = path.join(roomsDir, 'room-a.json')
    const roomBPath = path.join(roomsDir, 'room-b.json')
    fs.writeFileSync(roomAPath, JSON.stringify(roomA), { mode: 0o600 })
    fs.writeFileSync(roomBPath, JSON.stringify(roomB), { mode: 0o600 })

    fs.renameSync = (src, dst) => {
      if (dst === roomBPath) throw Object.assign(new Error('injected second-room rename failure'), { code: 'EIO' })
      return origRename(src, dst)
    }

    await assert.rejects(
      () => rotateHub({ home: H, port: 48710, dir: D, mode: 'disk', rekeyVault: true }),
      /injected second-room rename failure/,
    )

    // vault.key must NOT be restored (remains new key so room-a is decryptable)
    const curKeyRaw = fs.readFileSync(vaultKeyPath(H), 'utf8').trim()
    assert.notEqual(curKeyRaw, oldKeyRaw.trim())
    const newKey = Buffer.from(curKeyRaw, 'hex')
    const parsedA = JSON.parse(fs.readFileSync(roomAPath, 'utf8'))
    assert.match(decryptSecret(parsedA.people[0].token, newKey, roomTokenAad('room-a', 'p1')), /^[0-9a-f]{32}$/)
    assert.equal(listVaultBackups(H).length, 1, 'backup must be kept on partial failure')
  } finally {
    fs.renameSync = origRename
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('nit5: vault.key restore failure logs secret-free stderr warning and is included in thrown error', async () => {
  const H = tmpHome('agenthub-p2-nit5-')
  const origRename = fs.renameSync
  const origErr = console.error
  const stderrLines = []
  try {
    const roomsDir = path.join(H, 'rooms')
    fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })
    const oldKey = ensureVaultKey(H)
    const oldKeyHex = oldKey.toString('hex')
    const roomA = makeRoom('room-a', [
      { id: 'p1', name: 'alice', machine: 'human', state: 'active', plainToken: 'deadbeef000000000000000000000501' },
    ], oldKey)
    const roomAPath = path.join(roomsDir, 'room-a.json')
    fs.writeFileSync(roomAPath, JSON.stringify(roomA), { mode: 0o600 })

    let vaultRenameCount = 0
    const vf = vaultKeyPath(H)
    fs.renameSync = (src, dst) => {
      if (dst === roomAPath) throw new Error('injected room failure')
      if (dst === vf) {
        vaultRenameCount++
        if (vaultRenameCount === 2) throw new Error('injected restore failure')
      }
      return origRename(src, dst)
    }
    console.error = (...args) => { stderrLines.push(args.join(' ')) }

    let caught = null
    try {
      await rotateHub({ home: H, port: 48710, dir: D, mode: 'disk', rekeyVault: true })
    } catch (e) {
      caught = e
    }
    assert.ok(caught)
    assert.match(caught.message, /vault\.key 자동 복원도 실패: injected restore failure/)
    assert.ok(!caught.message.includes(oldKeyHex), 'thrown error must not leak key hex')
    assert.ok(stderrLines.some((l) => l.includes('vault.key 백업 복원 실패') && l.includes('injected restore failure')))
    assert.ok(stderrLines.every((l) => !l.includes(oldKeyHex)), 'stderr must not leak key hex')
  } finally {
    fs.renameSync = origRename
    console.error = origErr
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('R2: pruneVaultBackups bounds backups, and live-verified restart rotation deletes its vault.key backup', async () => {
  const H = tmpHome('agenthub-p2-r2-')
  let serverPid = null
  try {
    // Unit test pruneVaultBackups
    ensureVaultKey(H)
    for (let i = 0; i < 7; i++) rotateVaultKey(H)
    assert.equal(listVaultBackups(H).length, 7)
    const removed = pruneVaultBackups(H, { maxKeep: 3 })
    assert.equal(removed, 4)
    assert.equal(listVaultBackups(H).length, 3)

    // Live restart verification deletes the newly created backup
    const H2 = tmpHome('agenthub-p2-r2-live-')
    try {
      const port = await freePort()
      ensureVaultKey(H2)
      const res = await rotateHub({ home: H2, port, dir: D, mode: 'restart', rekeyVault: true })
      serverPid = res.serverPid
      assert.equal(res.rekeyedVault, true)
      assert.equal(listVaultBackups(H2).length, 0, 'live-verified rotation should remove vault.key backup')
    } finally {
      if (serverPid) { try { process.kill(serverPid, 'SIGTERM') } catch {} }
      fs.rmSync(H2, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('R4: rotateHubLocked reads each room JSON only once (no double preparseRooms)', async () => {
  const H = tmpHome('agenthub-p2-r4-')
  const origReadFileSync = fs.readFileSync
  try {
    const roomsDir = path.join(H, 'rooms')
    fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })
    const oldKey = ensureVaultKey(H)
    const roomA = makeRoom('room-a', [
      { id: 'p1', name: 'alice', machine: 'human', state: 'active', plainToken: 'deadbeef000000000000000000000401' },
    ], oldKey)
    const roomAPath = path.join(roomsDir, 'room-a.json')
    fs.writeFileSync(roomAPath, JSON.stringify(roomA), { mode: 0o600 })

    let reads = 0
    fs.readFileSync = (p, ...rest) => {
      if (p === roomAPath) reads++
      return origReadFileSync(p, ...rest)
    }
    await rotateHub({ home: H, port: 48710, dir: D, mode: 'disk' })
    assert.equal(reads, 1, `expected room-a.json to be read once, got ${reads}`)
  } finally {
    fs.readFileSync = origReadFileSync
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('N2: stale keepSeatAsync with old expectedEpoch does not overwrite seat rotated while waiting on lock', async () => {
  const H = tmpHome('agenthub-p2-n2-')
  try {
    ensureVaultKey(H)
    const sf = path.join(H, 'plugin-seats-codex.json')
    const epochBefore = readRotationEpoch(H)
    assert.equal(epochBefore, 0)

    // Simulate rotation holding seatsLock
    const release = acquireLock(seatsLockPath(H))
    const staleKeepPromise = keepSeatAsync(H, sf, 'room-a', 'alice', '48710.room-a.oldtoken111111111111111111111111', {
      expectedEpoch: epochBefore,
    })

    // While holding lock, rotation writes new seat code and bumps epoch
    writeEncryptedSeats(H, sf, { 'room-a': { alice: '48710.room-a.newtoken222222222222222222222222' } })
    const epochAfter = bumpRotationEpoch(H)
    assert.equal(epochAfter, 1)
    release()

    const result = await staleKeepPromise
    assert.equal(result.skippedStale, true)

    // Seat file must retain the rotated new code, not the stale old code
    const seats = readEncryptedSeats(H, sf)
    assert.equal(seats['room-a'].alice, '48710.room-a.newtoken222222222222222222222222')
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('nit3: valid JSON seat file with undecryptable entry is backed up to .corrupt.* before overwrite; healthy rekey-vault is not', async () => {
  const H = tmpHome('agenthub-p2-nit3-')
  try {
    const roomsDir = path.join(H, 'rooms')
    fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })
    const key = ensureVaultKey(H)
    const wrongKey = crypto.randomBytes(32)

    const roomA = makeRoom('room-a', [
      { id: 'p1', name: 'alice', machine: 'tool', harness: 'codex', state: 'active', plainToken: 'deadbeef000000000000000000000301' },
    ], key)
    fs.writeFileSync(path.join(roomsDir, 'room-a.json'), JSON.stringify(roomA), { mode: 0o600 })

    // Write valid JSON with an undecryptable ciphertext (encrypted with wrongKey)
    const sf = path.join(H, 'plugin-seats-codex.json')
    const rawSeatJson = JSON.stringify({
      'room-a': { alice: encryptSecret('48710.room-a.old', wrongKey, seatCodeAad('room-a', 'alice')) },
    })
    fs.writeFileSync(sf, rawSeatJson, { mode: 0o600 })

    rotateParticipantsAndSeats(H, 48710, key)
    const backups = listCorruptSeatBackups(H, 'codex')
    assert.equal(backups.length, 1, 'expected .corrupt.* backup for undecryptable valid JSON seat file')
    const bakPath = path.join(H, backups[0])
    assert.equal(fs.statSync(bakPath).mode & 0o777, 0o600)
    assert.equal(fs.readFileSync(bakPath, 'utf8'), rawSeatJson)

    // Now run a healthy --rekey-vault: seat file encrypted with oldKey should NOT produce a new .corrupt.* backup
    await rotateHub({ home: H, port: 48710, dir: D, mode: 'disk', rekeyVault: true })
    assert.equal(listCorruptSeatBackups(H, 'codex').length, 1, 'healthy --rekey-vault must not create spurious .corrupt.* backup')
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('nit4: seat file read failure aborts BEFORE mutating any room and restores vault.key', async () => {
  const H = tmpHome('agenthub-p2-nit4-')
  try {
    const roomsDir = path.join(H, 'rooms')
    fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })
    const oldKey = ensureVaultKey(H)
    const oldKeyRaw = fs.readFileSync(vaultKeyPath(H), 'utf8')

    const roomA = makeRoom('room-a', [
      { id: 'p1', name: 'alice', machine: 'tool', harness: 'codex', state: 'active', plainToken: 'deadbeef000000000000000000000404' },
    ], oldKey)
    const roomAPath = path.join(roomsDir, 'room-a.json')
    const roomABefore = JSON.stringify(roomA)
    fs.writeFileSync(roomAPath, roomABefore, { mode: 0o600 })

    // Make plugin-seats-codex.json a directory so reading it throws EISDIR
    fs.mkdirSync(path.join(H, 'plugin-seats-codex.json'), { mode: 0o700 })

    await assert.rejects(
      () => rotateHub({ home: H, port: 48710, dir: D, mode: 'disk', rekeyVault: true }),
      /EISDIR/,
    )

    // Room must be untouched and vault.key must be restored
    assert.equal(fs.readFileSync(roomAPath, 'utf8'), roomABefore)
    assert.equal(fs.readFileSync(vaultKeyPath(H), 'utf8'), oldKeyRaw)
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('nit6: 0-byte seat file produces no .corrupt.* backup; non-object JSON seat files are backed up verbatim', () => {
  // 0-byte seat file
  const H0 = tmpHome('agenthub-p2-nit6-empty-')
  try {
    const roomsDir = path.join(H0, 'rooms')
    fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })
    const key = ensureVaultKey(H0)
    const roomA = makeRoom('room-a', [
      { id: 'p1', name: 'alice', machine: 'tool', harness: 'codex', state: 'active', plainToken: 'deadbeef000000000000000000000601' },
    ], key)
    fs.writeFileSync(path.join(roomsDir, 'room-a.json'), JSON.stringify(roomA), { mode: 0o600 })
    const sf = path.join(H0, 'plugin-seats-codex.json')
    fs.writeFileSync(sf, '', { mode: 0o600 })

    rotateParticipantsAndSeats(H0, 48710, key)
    assert.equal(listCorruptSeatBackups(H0, 'codex').length, 0)
    const seats = readEncryptedSeats(H0, sf, key)
    assert.ok(seats['room-a']?.alice?.startsWith('48710.room-a.'))
  } finally {
    fs.rmSync(H0, { recursive: true, force: true })
  }

  // Non-object JSON seat files
  for (const raw of ['[]', '"hello"', '123', 'null']) {
    const H = tmpHome('agenthub-p2-nit6-nonobj-')
    try {
      const roomsDir = path.join(H, 'rooms')
      fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })
      const key = ensureVaultKey(H)
      const roomA = makeRoom('room-a', [
        { id: 'p1', name: 'alice', machine: 'tool', harness: 'codex', state: 'active', plainToken: 'deadbeef000000000000000000000602' },
      ], key)
      fs.writeFileSync(path.join(roomsDir, 'room-a.json'), JSON.stringify(roomA), { mode: 0o600 })
      const sf = path.join(H, 'plugin-seats-codex.json')
      fs.writeFileSync(sf, raw, { mode: 0o600 })

      rotateParticipantsAndSeats(H, 48710, key)
      const backups = listCorruptSeatBackups(H, 'codex')
      assert.equal(backups.length, 1, `expected .corrupt.* backup for ${raw}`)
      const bakPath = path.join(H, backups[0])
      assert.equal(fs.statSync(bakPath).mode & 0o777, 0o600)
      assert.equal(fs.readFileSync(bakPath, 'utf8'), raw)
    } finally {
      fs.rmSync(H, { recursive: true, force: true })
    }
  }
})

test('nit7: rotateVaultKey failure after backup attaches backupPath to thrown error and cleans up .tmp', () => {
  const H = tmpHome('agenthub-p2-nit7-')
  try {
    ensureVaultKey(H)
    let caught = null
    try {
      rotateVaultKey(H, {
        withMeta: true,
        _beforeRename: () => { throw new Error('injected rename failure') },
      })
    } catch (err) {
      caught = err
    }
    assert.ok(caught)
    assert.ok(caught.backupPath && fs.existsSync(caught.backupPath), 'expected err.backupPath to point to existing backup')
    assert.equal(fs.statSync(caught.backupPath).mode & 0o777, 0o600)
    const tmps = fs.readdirSync(H).filter((n) => n.endsWith('.tmp'))
    assert.equal(tmps.length, 0, 'expected .tmp to be cleaned up')
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

// ---- P2 수정 라운드 회귀 테스트 (비평 #8: P1, P2, R3+R1, P3, P4, P6, P7 문서 제외, 참고) ----

test('P1: keepSeatWithRecovery — rotation missed participant: stale skip then fresh-epoch retry writes s.code', async () => {
  const H = tmpHome('agenthub-p2fix-p1-missed-')
  try {
    ensureVaultKey(H)
    const sf = path.join(H, 'plugin-seats-codex.json')
    const code = `48710.room-a.${'a'.repeat(32)}`
    const epochBefore = readRotationEpoch(H)
    assert.equal(epochBefore, 0)

    // 회전이 좌석 락을 쥔 채 epoch만 올리고 좌석은 안 쓴 경우(참가자를 놓침)를 재현한다.
    const release = acquireLock(seatsLockPath(H))
    const p = keepSeatWithRecovery(H, sf, 'room-a', 'alice', code, { expectedEpoch: epochBefore })
    bumpRotationEpoch(H)
    release()

    const res = await p
    assert.equal(res.skippedStale, false)
    assert.equal(res.code, code)
    assert.equal(readEncryptedSeats(H, sf)['room-a'].alice, code, 'seat must be persisted so the next seat() finds it')
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P1: keepSeatWithRecovery — rotation saw participant: returns disk code without overwriting it with stale s.code', async () => {
  const H = tmpHome('agenthub-p2fix-p1-seen-')
  try {
    ensureVaultKey(H)
    const sf = path.join(H, 'plugin-seats-codex.json')
    const staleCode = `48710.room-a.${'a'.repeat(32)}`
    const rotatedCode = `48710.room-a.${'b'.repeat(32)}`
    const epochBefore = readRotationEpoch(H)
    assert.equal(epochBefore, 0)

    const release = acquireLock(seatsLockPath(H))
    const p = keepSeatWithRecovery(H, sf, 'room-a', 'alice', staleCode, { expectedEpoch: epochBefore })
    // 회전이 참가자를 보고 새 코드를 쓰고 epoch을 올린 경우
    writeEncryptedSeats(H, sf, { 'room-a': { alice: rotatedCode } })
    bumpRotationEpoch(H)
    release()

    const res = await p
    assert.equal(res.skippedStale, false)
    assert.equal(res.code, rotatedCode)
    assert.equal(res.recoveredFromDisk, true)
    assert.equal(readEncryptedSeats(H, sf)['room-a'].alice, rotatedCode, 'rotated seat must not be clobbered by stale s.code')
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P1: keepSeatWithRecovery — double skip falls back to unconditional keep with s.code', async () => {
  const H = tmpHome('agenthub-p2fix-p1-double-')
  try {
    ensureVaultKey(H)
    const sf = path.join(H, 'plugin-seats-codex.json')
    const code = `48710.room-a.${'c'.repeat(32)}`
    const epochBefore = readRotationEpoch(H)
    assert.equal(epochBefore, 0)

    const release = acquireLock(seatsLockPath(H))
    const p = keepSeatWithRecovery(H, sf, 'room-a', 'alice', code, {
      expectedEpoch: epochBefore,
      // 재시도 직전에 또 다른 회전이 epoch을 한 번 더 올리는 경합을 재현한다.
      _beforeRetry: () => {
        const rel2 = acquireLock(seatsLockPath(H))
        try { bumpRotationEpoch(H) } finally { rel2() }
      },
    })
    bumpRotationEpoch(H) // 첫 번째 회전: epoch 0 -> 1, 좌석은 안 씀
    release()

    const res = await p
    assert.equal(res.skippedStale, false)
    assert.equal(res.code, code)
    assert.equal(res.recoveredByRewrite, true)
    assert.equal(readRotationEpoch(H), 2)
    assert.equal(readEncryptedSeats(H, sf)['room-a'].alice, code)
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P2: room-level non-object and entry-level non-string seat values are backed up and preserved raw', () => {
  const H = tmpHome('agenthub-p2fix-p2-')
  try {
    const roomsDir = path.join(H, 'rooms')
    fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })
    const key = ensureVaultKey(H)
    const roomA = makeRoom('room-a', [
      { id: 'p1', name: 'alice', machine: 'tool', harness: 'codex', state: 'active', plainToken: 'deadbeef000000000000000000000701' },
    ], key)
    fs.writeFileSync(path.join(roomsDir, 'room-a.json'), JSON.stringify(roomA), { mode: 0o600 })

    const sf = path.join(H, 'plugin-seats-codex.json')
    const rawSeatJson = JSON.stringify({
      'room-a': 'x', // 방 단위 비객체 값
      'room-b': { carol: 123 }, // 항목 단위 비문자열 값(활성 참가자 아님)
      'room-c': 'y', // 방 단위 비객체 값(활성 참가자 없음)
    })
    fs.writeFileSync(sf, rawSeatJson, { mode: 0o600 })

    rotateParticipantsAndSeats(H, 48710, key)

    // 비정상 항목이 있어도 원본 바이트 백업이 생긴다.
    const backups = listCorruptSeatBackups(H, 'codex')
    assert.equal(backups.length, 1, 'expected .corrupt.* backup for non-object/non-string seat values')
    assert.equal(fs.readFileSync(path.join(H, backups[0]), 'utf8'), rawSeatJson)

    // 새 파일: 활성 참가자 alice는 새 코드로, 비정상 값은 원본 그대로 보존된다.
    const next = JSON.parse(fs.readFileSync(sf, 'utf8'))
    assert.equal(next['room-c'], 'y', 'room-level non-object value must be preserved verbatim')
    assert.equal(next['room-b'].carol, 123, 'entry-level non-string value must be preserved verbatim')
    const seats = readEncryptedSeats(H, sf, key)
    assert.ok(seats['room-a']?.alice?.startsWith('48710.room-a.'), 'active seat must still be written despite room-level anomaly')
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('R3: atomicWrite0600 post-rename fsyncDir failure is a warning, not a failed write', () => {
  const H = tmpHome('agenthub-p2fix-r3-')
  const origFsync = fs.fsyncSync
  const origFstat = fs.fstatSync
  const origErr = console.error
  const stderrLines = []
  try {
    console.error = (...args) => { stderrLines.push(args.join(' ')) }
    fs.fsyncSync = (fd, ...rest) => {
      let isDir = false
      try { isDir = origFstat(fd).isDirectory() } catch {}
      if (isDir) throw Object.assign(new Error('injected dir fsync EIO'), { code: 'EIO' })
      return origFsync(fd, ...rest)
    }
    const target = path.join(H, 'sample.txt')
    atomicWrite0600(target, 'hello-after-rename')
    assert.equal(fs.readFileSync(target, 'utf8'), 'hello-after-rename', 'renamed content must be visible despite fsyncDir failure')
    assert.ok(stderrLines.some((l) => l.includes('fsync 실패') || l.includes('fsync')), 'expected a secret-free fsync warning on stderr')
  } finally {
    fs.fsyncSync = origFsync
    console.error = origErr
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P5: rotateVaultKey post-rename fsyncDir failure is a warning; new vault.key stays on disk', () => {
  const H = tmpHome('agenthub-p2fix-p5-')
  const origFsync = fs.fsyncSync
  const origFstat = fs.fstatSync
  const origErr = console.error
  const stderrLines = []
  try {
    ensureVaultKey(H)
    const oldKeyRaw = fs.readFileSync(vaultKeyPath(H), 'utf8')
    console.error = (...args) => { stderrLines.push(args.join(' ')) }
    fs.fsyncSync = (fd, ...rest) => {
      let isDir = false
      try { isDir = origFstat(fd).isDirectory() } catch {}
      if (isDir) throw Object.assign(new Error('injected dir fsync EIO'), { code: 'EIO' })
      return origFsync(fd, ...rest)
    }
    const res = rotateVaultKey(H, { withMeta: true })
    assert.ok(res.key)
    assert.notEqual(fs.readFileSync(vaultKeyPath(H), 'utf8'), oldKeyRaw, 'new vault.key must remain on disk')
    assert.ok(stderrLines.some((l) => l.includes('fsync 실패') || l.includes('fsync')), 'expected a secret-free fsync warning on stderr')
  } finally {
    fs.fsyncSync = origFsync
    console.error = origErr
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P3: pruneVaultBackups removes vault.key.empty.*.bak; pruneCorruptSeatBackups bounds .corrupt.* files', () => {
  const H = tmpHome('agenthub-p2fix-p3-')
  try {
    // vault.key.empty.*.bak: ensureVaultKey가 실제로 만드는 형식
    fs.writeFileSync(path.join(H, 'vault.key'), '', { mode: 0o600 })
    ensureVaultKey(H)
    const freshEmpty = fs.readdirSync(H).filter((n) => n.startsWith('vault.key.empty.'))
    assert.equal(freshEmpty.length, 1, 'expected one real empty backup from ensureVaultKey')
    // 40일 지난 가짜 empty 백업 3개
    const oldTs = Date.now() - 40 * 24 * 60 * 60 * 1000
    for (let i = 0; i < 3; i++) {
      fs.writeFileSync(path.join(H, `vault.key.empty.${oldTs - i * 1000}.${process.pid}.abcdef0${i}.bak`), 'x')
    }
    const removedVault = pruneVaultBackups(H)
    assert.equal(removedVault, 3, 'old vault.key.empty.*.bak files must be pruned')
    assert.ok(fs.existsSync(path.join(H, freshEmpty[0])), 'fresh empty backup must be kept')

    // .corrupt.* 좌석 백업: 하니스별 5개·30일 기준
    const pid = process.pid
    const mkCorrupt = (harness, ts, hex) => path.join(H, `plugin-seats-${harness}.json.corrupt.${ts}.${pid}.${hex}`)
    const now = Date.now()
    for (let i = 0; i < 6; i++) fs.writeFileSync(mkCorrupt('codex', now - i * 1000, `abcdef0${i}`), 'x')
    fs.writeFileSync(mkCorrupt('codex', now - 40 * 24 * 60 * 60 * 1000, 'abcdef09'), 'x') // 기한 초과
    for (let i = 0; i < 2; i++) fs.writeFileSync(mkCorrupt('claude', now - i * 1000, `abcdef1${i}`), 'x')
    // 정리 대상이 아닌 파일은 그대로여야 한다
    fs.writeFileSync(path.join(H, 'plugin-seats-codex.json'), '{}', { mode: 0o600 })
    const removedCorrupt = pruneCorruptSeatBackups(H, { maxKeep: 3 })
    assert.equal(removedCorrupt, 4, 'expected 3 over-limit + 1 expired .corrupt.* files removed')
    const remainingCodex = fs.readdirSync(H).filter((n) => n.startsWith('plugin-seats-codex.json.corrupt.'))
    assert.equal(remainingCodex.length, 3, 'newest 3 codex corrupt backups must remain')
    assert.equal(fs.readdirSync(H).filter((n) => n.startsWith('plugin-seats-claude.json.corrupt.')).length, 2, 'claude backups under limit must remain')
    assert.ok(fs.existsSync(path.join(H, 'plugin-seats-codex.json')), 'live seat file must not be touched')
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P4: rotateVaultKey backup-write failure leaves err.backupPath unset and vault.key untouched', () => {
  const H = tmpHome('agenthub-p2fix-p4-')
  const origRename = fs.renameSync
  try {
    ensureVaultKey(H)
    const oldKeyRaw = fs.readFileSync(vaultKeyPath(H), 'utf8')
    fs.renameSync = (src, dst) => {
      if (typeof dst === 'string' && dst.includes('vault.key.') && dst.endsWith('.bak')) {
        throw Object.assign(new Error('injected backup rename failure'), { code: 'EIO' })
      }
      return origRename(src, dst)
    }
    let caught = null
    try {
      rotateVaultKey(H, { withMeta: true })
    } catch (err) {
      caught = err
    }
    assert.ok(caught, 'expected rotateVaultKey to throw')
    assert.match(caught.message, /injected backup rename failure/)
    assert.equal(caught.backupPath, undefined, 'err.backupPath must not point at a backup that was never written')
    assert.equal(fs.readFileSync(vaultKeyPath(H), 'utf8'), oldKeyRaw, 'vault.key must be untouched when backup write fails')
    assert.equal(fs.readdirSync(H).filter((n) => n.endsWith('.bak')).length, 0, 'no backup file must exist')
  } finally {
    fs.renameSync = origRename
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P6: epoch bump failure does not report rotation as failed; rooms stay rotated with the new key', async () => {
  const H = tmpHome('agenthub-p2fix-p6-')
  const origRename = fs.renameSync
  const origErr = console.error
  const stderrLines = []
  try {
    const roomsDir = path.join(H, 'rooms')
    fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })
    const oldKey = ensureVaultKey(H)
    const roomA = makeRoom('room-a', [
      { id: 'p1', name: 'alice', machine: 'human', state: 'active', plainToken: 'deadbeef000000000000000000000901' },
    ], oldKey)
    const roomAPath = path.join(roomsDir, 'room-a.json')
    fs.writeFileSync(roomAPath, JSON.stringify(roomA), { mode: 0o600 })
    const epochFile = rotateEpochPath(H)

    fs.renameSync = (src, dst) => {
      if (dst === epochFile) throw Object.assign(new Error('injected epoch write failure'), { code: 'EIO' })
      return origRename(src, dst)
    }
    console.error = (...args) => { stderrLines.push(args.join(' ')) }

    const res = await rotateHub({ home: H, port: 48710, dir: D, mode: 'disk', rekeyVault: true })
    assert.equal(res.rekeyedVault, true)
    assert.equal(res.rotationEpoch?.ok, false, 'epoch bump failure must be reported distinctly, not as rotation failure')
    assert.match(res.rotationEpoch?.error || '', /injected epoch write failure/)
    assert.ok(stderrLines.some((l) => l.includes('epoch') && l.includes('완료')), 'expected a "rotation done, epoch only failed" warning on stderr')
    // 방은 새 키로 회전된 채 남는다 (복원되면 안 됨 — 회전은 완료됐으므로)
    const newKeyRaw = fs.readFileSync(vaultKeyPath(H), 'utf8').trim()
    const newKey = Buffer.from(newKeyRaw, 'hex')
    const parsedA = JSON.parse(fs.readFileSync(roomAPath, 'utf8'))
    assert.match(decryptSecret(parsedA.people[0].token, newKey, roomTokenAad('room-a', 'p1')), /^[0-9a-f]{32}$/)
  } finally {
    fs.renameSync = origRename
    console.error = origErr
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('참고: rotation failure after server keys rotated reports that server keys already rotated', async () => {
  const makeHome = (prefix) => {
    const H = tmpHome(prefix)
    const roomsDir = path.join(H, 'rooms')
    fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })
    const oldKey = ensureVaultKey(H)
    const roomA = makeRoom('room-a', [
      { id: 'p1', name: 'alice', machine: 'human', state: 'active', plainToken: 'deadbeef000000000000000000000a01' },
    ], oldKey)
    const roomAPath = path.join(roomsDir, 'room-a.json')
    fs.writeFileSync(roomAPath, JSON.stringify(roomA), { mode: 0o600 })
    return { H, roomAPath }
  }

  // Case A: vault 백업 경로(rekeyVault) — 기존 메시지 + 서버 키 회전 고지
  {
    const { H, roomAPath } = makeHome('agenthub-p2fix-note-a-')
    const origRename = fs.renameSync
    try {
      fs.renameSync = (src, dst) => {
        if (dst === roomAPath) throw Object.assign(new Error('injected first-room rename failure'), { code: 'EIO' })
        return origRename(src, dst)
      }
      await assert.rejects(
        () => rotateHub({ home: H, port: 48710, dir: D, mode: 'disk', rekeyVault: true }),
        (e) => /injected first-room rename failure/.test(e.message) && /서버 키 3종.*이미 회전/.test(e.message) && /vault\.key 백업/.test(e.message),
      )
    } finally {
      fs.renameSync = origRename
      fs.rmSync(H, { recursive: true, force: true })
    }
  }

  // Case B: 일반 경로(rekeyVault 없음) — 원본 에러에 서버 키 회전 고지가 붙는다
  {
    const { H, roomAPath } = makeHome('agenthub-p2fix-note-b-')
    const origRename = fs.renameSync
    try {
      fs.renameSync = (src, dst) => {
        if (dst === roomAPath) throw Object.assign(new Error('injected first-room rename failure'), { code: 'EIO' })
        return origRename(src, dst)
      }
      await assert.rejects(
        () => rotateHub({ home: H, port: 48710, dir: D, mode: 'disk' }),
        (e) => /injected first-room rename failure/.test(e.message) && /서버 키 3종.*이미 회전/.test(e.message),
      )
    } finally {
      fs.renameSync = origRename
      fs.rmSync(H, { recursive: true, force: true })
    }
  }
})
