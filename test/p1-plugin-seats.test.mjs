// P1-2 & B5 regression tests: plugin-seats undecryptable entries, corrupt JSON preservation, inspection, and pruning.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureVaultKey, readEncryptedSeats, vaultKeyPath } from '../keys.mjs'
import { inspectSeatFile, keepSeat, pruneUndecryptableSeats, readSeatsPreservingRaw } from '../seat-lock.mjs'

test('P1-2: keepSeat preserves undecryptable plugin-seats entries and recovers them when vault.key is restored', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-seats-'))
  try {
    const file = path.join(H, 'plugin-seats-claude.json')
    // 1. Write initial seat with vault key K1
    ensureVaultKey(H)
    const k1Hex = fs.readFileSync(vaultKeyPath(H), 'utf8').trim()
    keepSeat(H, file, 'roomA', 'Alice - mac', '48710.roomA.secretA')
    const rawBefore = JSON.parse(fs.readFileSync(file, 'utf8'))
    const origCipher = rawBefore.roomA['Alice - mac']
    assert.ok(origCipher.startsWith('enc:v1:'))

    // 2. Replace vault.key with a different key K2 (simulating mismatch)
    const k2Hex = (k1Hex[0] === 'a' ? 'b' : 'a') + k1Hex.slice(1)
    fs.writeFileSync(vaultKeyPath(H), k2Hex + '\n', { mode: 0o600 })

    // Verify readSeatsPreservingRaw surfaces it under undecryptable and inspectSeatFile reports it without secrets
    const check = readSeatsPreservingRaw(H, file)
    assert.deepEqual(check.plain, {})
    assert.equal(check.corrupt, false)
    assert.equal(check.undecryptableCount, 1)
    assert.equal(check.undecryptable.roomA['Alice - mac'], origCipher)

    const report = inspectSeatFile(H, file)
    assert.deepEqual(report, { corrupt: false, plainCount: 0, undecryptableCount: 1, undecryptableRooms: ['roomA'] })

    // 3. Add a new seat for roomB under K2 — roomA's undecryptable ciphertext MUST survive verbatim
    keepSeat(H, file, 'roomB', 'Bob - mac', '48710.roomB.secretB')
    const rawAfter = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(rawAfter.roomA?.['Alice - mac'], origCipher, 'undecryptable seat ciphertext must not be lost')
    assert.ok(rawAfter.roomB?.['Bob - mac']?.startsWith('enc:v1:'))
    assert.equal(readEncryptedSeats(H, file).roomB['Bob - mac'], '48710.roomB.secretB')

    // 4. Restore K1 — roomA seat recovers cleanly!
    fs.writeFileSync(vaultKeyPath(H), k1Hex + '\n', { mode: 0o600 })
    const recovered = readEncryptedSeats(H, file)
    assert.equal(recovered.roomA?.['Alice - mac'], '48710.roomA.secretA')
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P1-2: keepSeat explicit overwrite or delete removes the targeted undecryptable entry only', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-seats-del-'))
  try {
    const file = path.join(H, 'plugin-seats-claude.json')
    ensureVaultKey(H)
    const k1Hex = fs.readFileSync(vaultKeyPath(H), 'utf8').trim()
    keepSeat(H, file, 'roomA', 'Alice - mac', '48710.roomA.oldA')
    keepSeat(H, file, 'roomA', 'Bob - mac', '48710.roomA.oldB')
    const rawOrig = JSON.parse(fs.readFileSync(file, 'utf8'))

    // Switch to K2
    const k2Hex = (k1Hex[0] === 'a' ? 'b' : 'a') + k1Hex.slice(1)
    fs.writeFileSync(vaultKeyPath(H), k2Hex + '\n', { mode: 0o600 })

    // Explicitly overwrite Alice with new valid code -> Bob stays preserved, Alice is updated
    keepSeat(H, file, 'roomA', 'Alice - mac', '48710.roomA.newA')
    const raw1 = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(raw1.roomA['Bob - mac'], rawOrig.roomA['Bob - mac'])
    assert.equal(readEncryptedSeats(H, file).roomA['Alice - mac'], '48710.roomA.newA')

    // Explicitly delete Bob -> Bob is removed, Alice remains
    keepSeat(H, file, 'roomA', 'Bob - mac', null)
    const raw2 = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(raw2.roomA['Bob - mac'], undefined)
    assert.equal(readEncryptedSeats(H, file).roomA['Alice - mac'], '48710.roomA.newA')
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P1-2 (B5): corrupted JSON plugin-seats file is backed up (.corrupt.*) verbatim before writing, or rejected with failOnCorrupt', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-seats-corrupt-'))
  try {
    const file = path.join(H, 'plugin-seats-claude.json')
    ensureVaultKey(H)
    const corruptPayload = '{"roomA":{"Alice":"enc:v1:truncated-partial-write'
    fs.writeFileSync(file, corruptPayload, { mode: 0o600 })

    // 1. readSeatsPreservingRaw flags corrupt: true and returns exact rawBuf
    const r = readSeatsPreservingRaw(H, file)
    assert.equal(r.corrupt, true)
    assert.equal(r.rawBuf.toString('utf8'), corruptPayload)
    assert.equal(inspectSeatFile(H, file).corrupt, true)

    // 2. failOnCorrupt: true refuses to overwrite and leaves file untouched
    assert.throws(
      () => keepSeat(H, file, 'roomB', 'Bob - mac', '48710.roomB.secretB', { failOnCorrupt: true }),
      (e) => e?.code === 'ESEATSCORRUPT',
    )
    assert.equal(fs.readFileSync(file, 'utf8'), corruptPayload)

    // 3. Default keepSeat backs up corrupt raw bytes to .corrupt.* (mode 0600) before writing new seat
    keepSeat(H, file, 'roomB', 'Bob - mac', '48710.roomB.secretB')
    const backups = fs.readdirSync(H).filter((n) => n.startsWith('plugin-seats-claude.json.corrupt.'))
    assert.equal(backups.length, 1, 'corrupt original must be backed up verbatim')
    const bakPath = path.join(H, backups[0])
    assert.equal(fs.statSync(bakPath).mode & 0o777, 0o600)
    assert.equal(fs.readFileSync(bakPath, 'utf8'), corruptPayload)
    assert.equal(readEncryptedSeats(H, file).roomB['Bob - mac'], '48710.roomB.secretB')

    // 4. Non-object top-level JSON (array) is also treated as corrupt and backed up
    const arrayPayload = '["not-a-seat-map"]'
    fs.writeFileSync(file, arrayPayload, { mode: 0o600 })
    assert.equal(readSeatsPreservingRaw(H, file).corrupt, true)
    keepSeat(H, file, 'roomC', 'Cara - mac', '48710.roomC.secretC')
    const backups2 = fs.readdirSync(H).filter((n) => n.startsWith('plugin-seats-claude.json.corrupt.'))
    assert.equal(backups2.length, 2)
    assert.ok(backups2.some((b) => fs.readFileSync(path.join(H, b), 'utf8') === arrayPayload))
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P1-2 (non-blocking): non-string/non-object raw entries survive keepSeat, and pruneUndecryptableSeats cleans up undecryptable entries on demand', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-seats-prune-'))
  try {
    const file = path.join(H, 'plugin-seats-claude.json')
    ensureVaultKey(H)
    const k1Hex = fs.readFileSync(vaultKeyPath(H), 'utf8').trim()
    keepSeat(H, file, 'roomOld', 'Old - mac', '48710.roomOld.secretOld')

    // Inject non-string and non-object metadata fields into the valid JSON
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    raw._meta = { version: 1 }
    raw._note = 'keep-me'
    raw.roomOld.numericField = 42
    fs.writeFileSync(file, JSON.stringify(raw), { mode: 0o600 })

    // Switch key so roomOld/Old becomes undecryptable
    const k2Hex = (k1Hex[0] === 'a' ? 'b' : 'a') + k1Hex.slice(1)
    fs.writeFileSync(vaultKeyPath(H), k2Hex + '\n', { mode: 0o600 })

    keepSeat(H, file, 'roomNew', 'New - mac', '48710.roomNew.secretNew')
    const afterKeep = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(afterKeep._note, 'keep-me', 'non-object top-level field must not be dropped')
    assert.equal(afterKeep.roomOld.numericField, 42, 'non-string seat value must not be dropped')

    // Dry-run prune reports count without deleting
    const dry = pruneUndecryptableSeats(H, file, { dryRun: true })
    assert.deepEqual(dry, { prunedCount: 1, remainingPlainCount: 1, dryRun: true })
    assert.equal(inspectSeatFile(H, file).undecryptableCount, 1)

    // Actual prune removes undecryptable entry while preserving valid seat
    const pruned = pruneUndecryptableSeats(H, file)
    assert.deepEqual(pruned, { prunedCount: 1, remainingPlainCount: 1, dryRun: false })
    assert.equal(inspectSeatFile(H, file).undecryptableCount, 0)
    assert.equal(readEncryptedSeats(H, file).roomNew['New - mac'], '48710.roomNew.secretNew')
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})
