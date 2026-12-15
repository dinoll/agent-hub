// B1 regression tests: safe --rekey-vault (pre-parse all rooms before mutation + vault.key backup).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  decryptSecret,
  encryptSecret,
  ensureVaultKey,
  readEncryptedSeats,
  roomTokenAad,
  rotateVaultKey,
  vaultKeyPath,
  writeEncryptedSeats,
} from '../keys.mjs'
import { rotateHub } from '../rotate.mjs'

const D = path.resolve(import.meta.dirname, '..')
const tmpHome = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

function listVaultBackups(home) {
  return fs.readdirSync(home).filter((n) => /^vault\.key\.\d+\.\d+\.[0-9a-f]+\.bak$/.test(n))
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

test('B1: corrupt room JSON aborts --rekey-vault before mutating vault.key, rooms, or seats', async () => {
  const H = tmpHome('agenthub-b1-corrupt-')
  try {
    const roomsDir = path.join(H, 'rooms')
    fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })

    const oldKey = ensureVaultKey(H)
    const oldKeyRaw = fs.readFileSync(vaultKeyPath(H), 'utf8')

    const roomA = makeRoom('room-a', [
      { id: 'p1', name: 'alice', machine: 'tool', harness: 'codex', state: 'active', plainToken: 'deadbeef000000000000000000000001' },
    ], oldKey)
    const roomC = makeRoom('room-c', [
      { id: 'p2', name: 'bob', machine: 'human', state: 'active', plainToken: 'deadbeef000000000000000000000002' },
    ], oldKey)

    const roomAPath = path.join(roomsDir, 'room-a.json')
    const roomBPath = path.join(roomsDir, 'room-b.json')
    const roomCPath = path.join(roomsDir, 'room-c.json')
    const roomABefore = JSON.stringify(roomA)
    const roomCBefore = JSON.stringify(roomC)
    fs.writeFileSync(roomAPath, roomABefore, { mode: 0o600 })
    fs.writeFileSync(roomBPath, '{not valid json', { mode: 0o600 })
    fs.writeFileSync(roomCPath, roomCBefore, { mode: 0o600 })

    const seatFile = path.join(H, 'plugin-seats-codex.json')
    writeEncryptedSeats(H, seatFile, { 'room-a': { alice: '48710.room-a.deadbeef000000000000000000000001' } }, oldKey)
    const seatBefore = fs.readFileSync(seatFile, 'utf8')

    await assert.rejects(
      () => rotateHub({ home: H, port: 48710, dir: D, mode: 'disk', rekeyVault: true }),
      /방 JSON 파싱 실패.*room-b\.json/,
    )

    // vault.key must be untouched
    assert.equal(fs.readFileSync(vaultKeyPath(H), 'utf8'), oldKeyRaw)
    assert.equal(listVaultBackups(H).length, 0)

    // healthy rooms and seats must be untouched and still decrypt with old key
    assert.equal(fs.readFileSync(roomAPath, 'utf8'), roomABefore)
    assert.equal(fs.readFileSync(roomCPath, 'utf8'), roomCBefore)
    assert.equal(fs.readFileSync(seatFile, 'utf8'), seatBefore)

    const parsedA = JSON.parse(fs.readFileSync(roomAPath, 'utf8'))
    const parsedC = JSON.parse(fs.readFileSync(roomCPath, 'utf8'))
    assert.equal(
      decryptSecret(parsedA.people[0].token, oldKey, roomTokenAad('room-a', 'p1')),
      'deadbeef000000000000000000000001',
    )
    assert.equal(
      decryptSecret(parsedC.people[0].token, oldKey, roomTokenAad('room-c', 'p2')),
      'deadbeef000000000000000000000002',
    )
    const seats = readEncryptedSeats(H, seatFile, oldKey)
    assert.equal(seats['room-a'].alice, '48710.room-a.deadbeef000000000000000000000001')
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('B1: happy path --rekey-vault backs up old vault.key (0600) and re-encrypts all rooms and seats with new key', async () => {
  const H = tmpHome('agenthub-b1-happy-')
  try {
    const roomsDir = path.join(H, 'rooms')
    fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })

    const oldKey = ensureVaultKey(H)
    const oldKeyRaw = fs.readFileSync(vaultKeyPath(H), 'utf8')

    const roomA = makeRoom('room-a', [
      { id: 'p1', name: 'alice', machine: 'tool', harness: 'codex', state: 'active', plainToken: 'deadbeef000000000000000000000011' },
    ], oldKey)
    const roomB = makeRoom('room-b', [
      { id: 'p2', name: 'bob', machine: 'human', state: 'active', plainToken: 'deadbeef000000000000000000000022' },
    ], oldKey)
    fs.writeFileSync(path.join(roomsDir, 'room-a.json'), JSON.stringify(roomA), { mode: 0o600 })
    fs.writeFileSync(path.join(roomsDir, 'room-b.json'), JSON.stringify(roomB), { mode: 0o600 })

    const seatFile = path.join(H, 'plugin-seats-codex.json')
    writeEncryptedSeats(H, seatFile, { 'room-a': { alice: '48710.room-a.deadbeef000000000000000000000011' } }, oldKey)

    const res = await rotateHub({ home: H, port: 48710, dir: D, mode: 'disk', rekeyVault: true })
    assert.equal(res.rekeyedVault, true)
    assert.equal(res.participants.roomsRotated, 2)
    assert.equal(res.participants.participantsRotated, 2)

    const newKeyRaw = fs.readFileSync(vaultKeyPath(H), 'utf8').trim()
    assert.notEqual(newKeyRaw, oldKeyRaw.trim())
    assert.equal(fs.statSync(vaultKeyPath(H)).mode & 0o777, 0o600)
    const newKey = Buffer.from(newKeyRaw, 'hex')

    // Old vault.key backup must exist with mode 0600 and exact old bytes
    const backups = listVaultBackups(H)
    assert.equal(backups.length, 1, 'expected exactly one vault.key.*.bak backup')
    const bakPath = path.join(H, backups[0])
    assert.equal(fs.statSync(bakPath).mode & 0o777, 0o600)
    assert.equal(fs.readFileSync(bakPath, 'utf8'), oldKeyRaw)

    // All room tokens must decrypt with new key and fail with old key
    const parsedA = JSON.parse(fs.readFileSync(path.join(roomsDir, 'room-a.json'), 'utf8'))
    const parsedB = JSON.parse(fs.readFileSync(path.join(roomsDir, 'room-b.json'), 'utf8'))
    const tokA = decryptSecret(parsedA.people[0].token, newKey, roomTokenAad('room-a', 'p1'))
    const tokB = decryptSecret(parsedB.people[0].token, newKey, roomTokenAad('room-b', 'p2'))
    assert.match(tokA, /^[0-9a-f]{32}$/)
    assert.match(tokB, /^[0-9a-f]{32}$/)
    assert.throws(() => decryptSecret(parsedA.people[0].token, oldKey, roomTokenAad('room-a', 'p1')))
    assert.throws(() => decryptSecret(parsedB.people[0].token, oldKey, roomTokenAad('room-b', 'p2')))

    // Seat file must decrypt with new key and match reissued token
    const seats = readEncryptedSeats(H, seatFile, newKey)
    assert.equal(seats['room-a'].alice, `48710.room-a.${tokA}`)
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('B1: rotateVaultKey writes backup with mode 0600 and returns Buffer by default or {key, backupPath} with withMeta', () => {
  const H = tmpHome('agenthub-b1-vk-')
  try {
    const k1 = ensureVaultKey(H)
    const k1Raw = fs.readFileSync(vaultKeyPath(H), 'utf8')

    const { key: k2, backupPath } = rotateVaultKey(H, { withMeta: true })
    assert.ok(Buffer.isBuffer(k2) && k2.length === 32)
    assert.notEqual(k2.toString('hex'), k1.toString('hex'))
    assert.ok(backupPath && fs.existsSync(backupPath))
    assert.equal(fs.statSync(backupPath).mode & 0o777, 0o600)
    assert.equal(fs.readFileSync(backupPath, 'utf8'), k1Raw)

    const k3 = rotateVaultKey(H)
    assert.ok(Buffer.isBuffer(k3) && k3.length === 32)
    assert.notEqual(k3.toString('hex'), k2.toString('hex'))
    assert.equal(listVaultBackups(H).length, 2)
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('B1: failure in server-key loop after rotateVaultKey restores old vault.key, preserves rooms, names backup, and leaks no key hex', async () => {
  const H = tmpHome('agenthub-b1-eisdir-')
  try {
    const roomsDir = path.join(H, 'rooms')
    fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })

    const oldKey = ensureVaultKey(H)
    const oldKeyHex = oldKey.toString('hex')
    const oldKeyRaw = fs.readFileSync(vaultKeyPath(H), 'utf8')

    const roomA = makeRoom('room-a', [
      { id: 'p1', name: 'alice', machine: 'tool', harness: 'codex', state: 'active', plainToken: 'deadbeef0000000000000000000000a1' },
    ], oldKey)
    const roomAPath = path.join(roomsDir, 'room-a.json')
    const roomABefore = JSON.stringify(roomA)
    fs.writeFileSync(roomAPath, roomABefore, { mode: 0o600 })

    // Pre-create owner.token as a directory so writeRotatedKey throws EISDIR after rotateVaultKey
    fs.mkdirSync(path.join(H, 'owner.token'), { mode: 0o700 })

    let caught = null
    try {
      await rotateHub({ home: H, port: 48710, dir: D, mode: 'disk', rekeyVault: true })
    } catch (err) {
      caught = err
    }
    assert.ok(caught, 'expected rotateHub to throw when owner.token is a directory')

    const backups = listVaultBackups(H)
    assert.equal(backups.length, 1, 'expected one vault.key backup')
    const bakPath = path.join(H, backups[0])
    assert.equal(fs.statSync(bakPath).mode & 0o777, 0o600)
    assert.equal(fs.readFileSync(bakPath, 'utf8'), oldKeyRaw)

    // Error message must name the backup path and must NOT contain any 64-char key hex
    assert.ok(caught.message.includes(bakPath), `error message should name backup path: ${caught.message}`)
    assert.ok(!caught.message.includes(oldKeyHex), 'error message must not contain old vault key hex')
    assert.doesNotMatch(caught.message, /[0-9a-f]{64}/i, 'error message must not contain any 64-char hex key material')

    // vault.key must be restored to the old key
    assert.equal(fs.readFileSync(vaultKeyPath(H), 'utf8'), oldKeyRaw)

    // Room must be untouched and still decrypt with the old key
    assert.equal(fs.readFileSync(roomAPath, 'utf8'), roomABefore)
    const parsedA = JSON.parse(fs.readFileSync(roomAPath, 'utf8'))
    assert.equal(
      decryptSecret(parsedA.people[0].token, oldKey, roomTokenAad('room-a', 'p1')),
      'deadbeef0000000000000000000000a1',
    )
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('B1: malformed-shape room (null people entry or non-string id) aborts --rekey-vault without mutating vault.key or healthy rooms', async () => {
  const cases = [
    {
      label: 'null people entry',
      badRoom: { id: 'room-b', title: 'Bad', people: [null], messages: [] },
    },
    {
      label: 'non-string person id',
      badRoom: { id: 'room-b', title: 'Bad', people: [{ id: 123, name: 'bad', machine: 'human' }], messages: [] },
    },
    {
      label: 'non-string room id',
      badRoom: { id: 456, title: 'Bad', people: [{ id: 'p2', name: 'bad', machine: 'human' }], messages: [] },
    },
  ]

  for (const c of cases) {
    const H = tmpHome('agenthub-b1-shape-')
    try {
      const roomsDir = path.join(H, 'rooms')
      fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })

      const oldKey = ensureVaultKey(H)
      const oldKeyRaw = fs.readFileSync(vaultKeyPath(H), 'utf8')

      const roomA = makeRoom('room-a', [
        { id: 'p1', name: 'alice', machine: 'tool', harness: 'codex', state: 'active', plainToken: 'deadbeef0000000000000000000000b1' },
      ], oldKey)
      const roomAPath = path.join(roomsDir, 'room-a.json')
      const roomBPath = path.join(roomsDir, 'room-b.json')
      const roomABefore = JSON.stringify(roomA)
      fs.writeFileSync(roomAPath, roomABefore, { mode: 0o600 })
      fs.writeFileSync(roomBPath, JSON.stringify(c.badRoom), { mode: 0o600 })

      await assert.rejects(
        () => rotateHub({ home: H, port: 48710, dir: D, mode: 'disk', rekeyVault: true }),
        /방 JSON 형식 오류.*room-b\.json/,
        `expected shape error for ${c.label}`,
      )

      // Nothing should have changed
      assert.equal(fs.readFileSync(vaultKeyPath(H), 'utf8'), oldKeyRaw, `vault.key changed for ${c.label}`)
      assert.equal(listVaultBackups(H).length, 0, `unexpected backup for ${c.label}`)
      assert.equal(fs.readFileSync(roomAPath, 'utf8'), roomABefore, `room-a changed for ${c.label}`)
      const parsedA = JSON.parse(fs.readFileSync(roomAPath, 'utf8'))
      assert.equal(
        decryptSecret(parsedA.people[0].token, oldKey, roomTokenAad('room-a', 'p1')),
        'deadbeef0000000000000000000000b1',
      )
    } finally {
      fs.rmSync(H, { recursive: true, force: true })
    }
  }
})

test('B1: corrupt seat file is backed up (.corrupt.*, 0600) verbatim before overwriting and active seats are rekeyed', async () => {
  const H = tmpHome('agenthub-b1-corrupt-seat-')
  try {
    const roomsDir = path.join(H, 'rooms')
    fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })

    const oldKey = ensureVaultKey(H)
    const roomA = makeRoom('room-a', [
      { id: 'p1', name: 'alice', machine: 'tool', harness: 'codex', state: 'active', plainToken: 'deadbeef0000000000000000000000c1' },
    ], oldKey)
    fs.writeFileSync(path.join(roomsDir, 'room-a.json'), JSON.stringify(roomA), { mode: 0o600 })

    const seatFile = path.join(H, 'plugin-seats-codex.json')
    const corruptBytes = '{corrupt-seat-json-bytes'
    fs.writeFileSync(seatFile, corruptBytes, { mode: 0o600 })

    const res = await rotateHub({ home: H, port: 48710, dir: D, mode: 'disk', rekeyVault: true })
    assert.equal(res.rekeyedVault, true)

    // .corrupt.* backup must exist with mode 0600 and exact original bytes
    const corruptBackups = fs.readdirSync(H).filter((n) => /^plugin-seats-codex\.json\.corrupt\.\d+\.\d+\.[0-9a-f]+$/.test(n))
    assert.equal(corruptBackups.length, 1, 'expected exactly one .corrupt.* backup for corrupt seat file')
    const corruptBakPath = path.join(H, corruptBackups[0])
    assert.equal(fs.statSync(corruptBakPath).mode & 0o777, 0o600)
    assert.equal(fs.readFileSync(corruptBakPath, 'utf8'), corruptBytes)

    // Active seat must be rekeyed and decrypt with new vault key
    const newKey = Buffer.from(fs.readFileSync(vaultKeyPath(H), 'utf8').trim(), 'hex')
    const parsedA = JSON.parse(fs.readFileSync(path.join(roomsDir, 'room-a.json'), 'utf8'))
    const newTokA = decryptSecret(parsedA.people[0].token, newKey, roomTokenAad('room-a', 'p1'))
    const seats = readEncryptedSeats(H, seatFile, newKey)
    assert.equal(seats['room-a'].alice, `48710.room-a.${newTokA}`)
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})
