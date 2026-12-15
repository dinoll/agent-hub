// Tests for room soft-delete trash, hot-load restore, 30-day retention purge, and mirror preservation.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import {
  MS_PER_DAY,
  RETENTION_DAYS,
  RETENTION_MS,
  activeRoomPath,
  listTrashedRooms,
  moveRoomToTrash,
  purgeExpiredTrash,
  restoreRoomFromTrash,
  trashDir,
  trashRoomsDir,
  trashedMetaPath,
  trashedRoomPath,
} from '../trash.mjs'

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

test('trash.mjs unit: move to trash, permissions, restore, 30-day boundary purge, and fail-closed metadata', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-trash-unit-'))
  try {
    fs.mkdirSync(path.join(H, 'rooms'), { recursive: true, mode: 0o700 })
    const secretTok = 'deadbeef0123456789abcdef0123456789abcdef01234567'
    const mkRoom = (id, title) => {
      const r = {
        id,
        kind: 'chat',
        title,
        status: 'done',
        createdAt: 1700000000000,
        messages: [{ n: 1, from: '주최자', text: 'hello', kind: 'owner', at: 1700000001000 }],
        people: [{ id: 'p1', name: 'Claude - test', token: secretTok, machine: 'tool', state: 'joined' }],
      }
      fs.writeFileSync(activeRoomPath(H, id), JSON.stringify(r), { mode: 0o600 })
      return r
    }

    const baseNow = 1_800_000_000_000
    const rFresh = mkRoom('aaaa1111', 'Fresh Room')
    const rJustUnder = mkRoom('bbbb2222', 'Just Under 30d')
    const rExact30 = mkRoom('cccc3333', 'Exact 30d')
    const rOld35 = mkRoom('dddd4444', 'Old 35d')
    const rNoMeta = mkRoom('eeee5555', 'Missing Meta')

    // Move rooms to trash with controlled timestamps
    const tFresh = moveRoomToTrash(H, rFresh, { now: baseNow - 5 * MS_PER_DAY })
    moveRoomToTrash(H, rJustUnder, { now: baseNow - (RETENTION_MS - 1000) }) // 29d 23h 59m 59s ago
    moveRoomToTrash(H, rExact30, { now: baseNow - RETENTION_MS })            // exact 30d ago
    moveRoomToTrash(H, rOld35, { now: baseNow - 35 * MS_PER_DAY })           // 35d ago
    moveRoomToTrash(H, rNoMeta, { now: baseNow - 40 * MS_PER_DAY })
    // Remove sidecar meta for eeee5555 to verify fail-closed purge behavior
    fs.unlinkSync(trashedMetaPath(H, 'eeee5555'))

    // Directory permissions 0700 and file permissions 0600
    assert.equal(fs.statSync(trashDir(H)).mode & 0o777, 0o700)
    assert.equal(fs.statSync(trashRoomsDir(H)).mode & 0o777, 0o700)
    assert.equal(fs.statSync(tFresh.roomPath).mode & 0o777, 0o600)
    assert.equal(fs.statSync(tFresh.metaPath).mode & 0o777, 0o600)

    // Metadata has deletedAt, retentionDays=30, and zero token leakage
    const metaRaw = fs.readFileSync(tFresh.metaPath, 'utf8')
    assert.ok(!metaRaw.includes(secretTok), 'trash .meta.json must never contain tokens')
    const meta = JSON.parse(metaRaw)
    assert.equal(meta.id, 'aaaa1111')
    assert.equal(meta.retentionDays, RETENTION_DAYS)
    assert.equal(meta.deletedAt, baseNow - 5 * MS_PER_DAY)
    assert.equal(meta.purgeAfter, meta.deletedAt + RETENTION_MS)

    // Path traversal rejection
    assert.throws(() => moveRoomToTrash(H, '../evil'), /올바르지 않은 방 ID/)
    assert.throws(() => restoreRoomFromTrash(H, '../evil'), /올바르지 않은 방 ID/)

    // List trashed rooms
    const listed = listTrashedRooms(H, { now: baseNow })
    assert.equal(listed.length, 5)
    const byId = Object.fromEntries(listed.map((x) => [x.id, x]))
    assert.equal(byId.aaaa1111.eligibleForPurge, false)
    assert.equal(byId.bbbb2222.eligibleForPurge, false)
    assert.equal(byId.cccc3333.eligibleForPurge, true)
    assert.equal(byId.dddd4444.eligibleForPurge, true)
    assert.equal(byId.eeee5555.metaValid, false)
    assert.equal(byId.eeee5555.eligibleForPurge, false)

    // Dry-run purge deletes nothing
    const dry = purgeExpiredTrash(H, { now: baseNow, dryRun: true })
    assert.deepEqual(dry.purged.map((x) => x.id), ['cccc3333', 'dddd4444'])
    assert.deepEqual(dry.kept.map((x) => x.id), ['aaaa1111', 'bbbb2222'])
    assert.deepEqual(dry.skipped.map((x) => x.id), ['eeee5555'])
    assert.ok(fs.existsSync(trashedRoomPath(H, 'cccc3333')))
    assert.ok(fs.existsSync(trashedRoomPath(H, 'dddd4444')))

    // Real purge removes ONLY >= 30d items; < 30d and invalid-meta items are strictly preserved
    const real = purgeExpiredTrash(H, { now: baseNow, dryRun: false })
    assert.deepEqual(real.purged.map((x) => x.id), ['cccc3333', 'dddd4444'])
    assert.deepEqual(real.kept.map((x) => x.id), ['aaaa1111', 'bbbb2222'])
    assert.deepEqual(real.skipped.map((x) => x.id), ['eeee5555'])

    assert.ok(!fs.existsSync(trashedRoomPath(H, 'cccc3333')))
    assert.ok(!fs.existsSync(trashedMetaPath(H, 'cccc3333')))
    assert.ok(!fs.existsSync(trashedRoomPath(H, 'dddd4444')))
    assert.ok(!fs.existsSync(trashedMetaPath(H, 'dddd4444')))
    assert.ok(fs.existsSync(trashedRoomPath(H, 'aaaa1111')))
    assert.ok(fs.existsSync(trashedRoomPath(H, 'bbbb2222')), '29d 23h 59m 59s item must NOT be purged')
    assert.ok(fs.existsSync(trashedRoomPath(H, 'eeee5555')), 'missing-meta item must NOT be purged')

    // Restore aaaa1111 back to rooms/
    const restored = restoreRoomFromTrash(H, 'aaaa1111')
    assert.equal(restored.id, 'aaaa1111')
    assert.ok(fs.existsSync(activeRoomPath(H, 'aaaa1111')))
    assert.ok(!fs.existsSync(trashedRoomPath(H, 'aaaa1111')))
    assert.ok(!fs.existsSync(trashedMetaPath(H, 'aaaa1111')))

    // Restoring already-missing ID fails with 404
    assert.throws(() => restoreRoomFromTrash(H, 'aaaa1111'), /휴지통에 없는 방/)
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('server & CLI E2E: delete->trash (mirror preserved), hot restore, auth checks, CLI/API purge, and startup auto-purge', { timeout: 60000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-trash-e2e-'))
  const MIRROR = path.join(H, 'mirror')
  const PORT = 48970
  const baseEnv = {
    ...process.env,
    AGENTTALK_HOME: H,
    AGENTTALK_PORT: String(PORT),
    AGENTTALK_LOCAL_PEERS: 'python',
    AGENTTALK_NO_AUTOUPDATE: '1',
    AGENTHUB_MIRROR_DIR: MIRROR,
  }
  const spawnSrv = () => spawn(process.execPath, [path.join(D, 'server.mjs')], { env: baseEnv, stdio: 'ignore' })
  const runCli = (args) => spawnSync(process.execPath, [path.join(D, 'aigit.mjs'), ...args], { env: baseEnv, encoding: 'utf8' })

  // Pin app dir so aigit.mjs runs directly from fork directory in temp HOME
  fs.writeFileSync(path.join(H, 'config.json'), JSON.stringify({ app: D }), { mode: 0o600 })

  let s = spawnSrv()
  try {
    await waitHello(PORT)
    const own = fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim()
    const spec = fs.readFileSync(path.join(H, 'spectator.token'), 'utf8').trim()
    const plug = fs.readFileSync(path.join(H, 'plugin.token'), 'utf8').trim()

    const call = async (tok, method, p, body) => {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/${p}`, {
        method,
        headers: { 'x-agenttalk': tok, 'content-type': 'application/json' },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      return { status: r.status, j: await r.json().catch(() => ({})) }
    }

    // 1. Create room 1 with a tool participant, post messages, render mirror before deleting
    const c1 = await call(own, 'POST', 'rooms', {
      kind: 'chat',
      title: 'Trash E2E Room 1',
      who: [{ machine: 'tool', name: 'Claude - trash-test', harness: 'claude' }],
    })
    assert.equal(c1.status, 200)
    const rid1 = c1.j.id
    const seatCode1 = c1.j.self[0].code
    const seatTok1 = seatCode1.split('.')[2]

    assert.equal((await call(own, 'POST', `rooms/${rid1}/tell`, { text: 'before delete msg' })).status, 200)
    const mirrorRun = spawnSync(process.execPath, [path.join(D, 'mirror.mjs'), rid1], { env: baseEnv, encoding: 'utf8' })
    assert.equal(mirrorRun.status, 0, mirrorRun.stderr)
    const mirrorMd = path.join(MIRROR, `${rid1}.md`)
    const mirrorHtml = path.join(MIRROR, `${rid1}.html`)
    assert.ok(fs.existsSync(mirrorMd))
    assert.ok(fs.existsSync(mirrorHtml))
    const mirrorMdBefore = fs.readFileSync(mirrorMd, 'utf8')

    // 2. Delete room 1 -> moves to trash, removed from memory, mirror untouched
    const del1 = await call(own, 'POST', `rooms/${rid1}/delete`, {})
    assert.equal(del1.status, 200)
    assert.equal(del1.j.ok, true)
    assert.equal(del1.j.trashed, true)
    assert.ok(typeof del1.j.deletedAt === 'number')

    assert.ok(!(await call(own, 'GET', 'rooms')).j.rooms.some((r) => r.id === rid1), 'deleted room must vanish from /api/rooms')
    assert.equal((await call(own, 'GET', `rooms/${rid1}`)).status, 404)
    assert.ok(!fs.existsSync(activeRoomPath(H, rid1)))
    assert.ok(fs.existsSync(trashedRoomPath(H, rid1)))
    assert.ok(fs.existsSync(trashedMetaPath(H, rid1)))
    assert.equal(fs.statSync(trashRoomsDir(H)).mode & 0o777, 0o700)
    assert.equal(fs.statSync(trashedRoomPath(H, rid1)).mode & 0o777, 0o600)
    assert.equal(fs.statSync(trashedMetaPath(H, rid1)).mode & 0o777, 0o600)

    // Static mirror MUST NOT be deleted or modified
    assert.ok(fs.existsSync(mirrorMd))
    assert.ok(fs.existsSync(mirrorHtml))
    assert.equal(fs.readFileSync(mirrorMd, 'utf8'), mirrorMdBefore)

    // 3. Auth check: spectator, plugin, participant, and unauth MUST get 403 on /api/trash*
    for (const badTok of ['', spec, plug, seatTok1]) {
      assert.equal((await call(badTok, 'GET', 'trash')).status, 403)
      assert.equal((await call(badTok, 'POST', `trash/${rid1}/restore`, {})).status, 403)
      assert.equal((await call(badTok, 'POST', 'trash/purge', {})).status, 403)
    }

    // Owner GET /api/trash lists rid1
    const trashList = await call(own, 'GET', 'trash')
    assert.equal(trashList.status, 200)
    assert.ok(trashList.j.rooms.some((r) => r.id === rid1 && r.eligibleForPurge === false))

    // 4. Restore room 1 via CLI (`aigit.mjs restore <id>`) — hot-reloads into live server without restart
    const cliTrash = runCli(['trash'])
    assert.equal(cliTrash.status, 0, cliTrash.stderr)
    assert.match(cliTrash.stdout, new RegExp(rid1))

    const cliRestore = runCli(['restore', rid1])
    assert.equal(cliRestore.status, 0, cliRestore.stderr)
    assert.ok(!cliRestore.stdout.includes(own) && !cliRestore.stdout.includes(seatTok1), 'CLI restore must never print tokens')
    assert.ok(fs.existsSync(activeRoomPath(H, rid1)))
    assert.ok(!fs.existsSync(trashedRoomPath(H, rid1)))
    assert.ok(!fs.existsSync(trashedMetaPath(H, rid1)))

    // Immediately visible & usable in the running server
    assert.ok((await call(own, 'GET', 'rooms')).j.rooms.some((r) => r.id === rid1))
    const fetched1 = await call(own, 'GET', `rooms/${rid1}`)
    assert.equal(fetched1.status, 200)
    assert.ok(fetched1.j.messages.some((m) => m.text === 'before delete msg'))

    // Owner can send a new message and tool participant can still post with decrypted token
    assert.equal((await call(own, 'POST', `rooms/${rid1}/tell`, { text: 'after restore owner msg' })).status, 200)
    assert.equal((await call(seatTok1, 'POST', `rooms/${rid1}/post`, { text: 'after restore tool msg' })).status, 200)
    const afterUse = await call(own, 'GET', `rooms/${rid1}`)
    assert.equal(afterUse.j.status, 'talking')
    assert.ok(afterUse.j.messages.some((m) => m.text === 'after restore owner msg'))
    assert.ok(afterUse.j.messages.some((m) => m.text === 'after restore tool msg'))

    // 5. Purge behavior: create rooms 2 (keep < 30d), 3 (age to 31d -> CLI purge), 4 (age to 31d -> startup auto-purge)
    const c2 = await call(own, 'POST', 'rooms', { kind: 'chat', title: 'Keep Recent', who: [{ machine: 'tool', name: 'Claude - r2' }] })
    const c3 = await call(own, 'POST', 'rooms', { kind: 'chat', title: 'Purge Old CLI', who: [{ machine: 'tool', name: 'Claude - r3' }] })
    const c4 = await call(own, 'POST', 'rooms', { kind: 'chat', title: 'Purge Old Startup', who: [{ machine: 'tool', name: 'Claude - r4' }] })
    const rid2 = c2.j.id, rid3 = c3.j.id, rid4 = c4.j.id

    assert.equal((await call(own, 'POST', `rooms/${rid2}/delete`, {})).status, 200)
    assert.equal((await call(own, 'POST', `rooms/${rid3}/delete`, {})).status, 200)

    // Artificially age rid3 to 31 days ago
    const meta3Path = trashedMetaPath(H, rid3)
    const meta3 = JSON.parse(fs.readFileSync(meta3Path, 'utf8'))
    meta3.deletedAt = Date.now() - 31 * MS_PER_DAY
    meta3.deletedAtIso = new Date(meta3.deletedAt).toISOString()
    fs.writeFileSync(meta3Path, JSON.stringify(meta3, null, 2) + '\n', { mode: 0o600 })

    // Dry-run CLI purge leaves rid3 intact
    const dryCli = runCli(['purge', '--dry-run'])
    assert.equal(dryCli.status, 0, dryCli.stderr)
    assert.match(dryCli.stdout, new RegExp(rid3))
    assert.ok(fs.existsSync(trashedRoomPath(H, rid3)))

    // Real CLI purge deletes rid3 (>= 30d) and keeps rid2 (< 30d)
    const purgeCli = runCli(['purge'])
    assert.equal(purgeCli.status, 0, purgeCli.stderr)
    assert.ok(!fs.existsSync(trashedRoomPath(H, rid3)))
    assert.ok(!fs.existsSync(trashedMetaPath(H, rid3)))
    assert.ok(fs.existsSync(trashedRoomPath(H, rid2)), 'recent trashed room (<30d) must NOT be purged')

    // 6. Server startup auto-purge: delete rid4, age to 31 days ago, restart server -> rid4 auto-purged, rid2 kept
    assert.equal((await call(own, 'POST', `rooms/${rid4}/delete`, {})).status, 200)
    const meta4Path = trashedMetaPath(H, rid4)
    const meta4 = JSON.parse(fs.readFileSync(meta4Path, 'utf8'))
    meta4.deletedAt = Date.now() - 31 * MS_PER_DAY
    meta4.deletedAtIso = new Date(meta4.deletedAt).toISOString()
    fs.writeFileSync(meta4Path, JSON.stringify(meta4, null, 2) + '\n', { mode: 0o600 })

    killIfAlive(s.pid)
    await nap(300)
    s = spawnSrv()
    await waitHello(PORT)

    assert.ok(!fs.existsSync(trashedRoomPath(H, rid4)), 'startup auto-purge must remove >=30d trash item')
    assert.ok(!fs.existsSync(trashedMetaPath(H, rid4)))
    assert.ok(fs.existsSync(trashedRoomPath(H, rid2)), 'startup auto-purge must keep <30d trash item')
    // Restored room 1 is still alive across restart
    assert.ok((await call(own, 'GET', 'rooms')).j.rooms.some((r) => r.id === rid1))

    // 7. HTTP API POST /api/trash/purge (dryRun + real) on an aged room
    const c5 = await call(own, 'POST', 'rooms', { kind: 'chat', title: 'Purge Old API', who: [{ machine: 'tool', name: 'Claude - r5' }] })
    const rid5 = c5.j.id
    assert.equal((await call(own, 'POST', `rooms/${rid5}/delete`, {})).status, 200)
    const meta5Path = trashedMetaPath(H, rid5)
    const meta5 = JSON.parse(fs.readFileSync(meta5Path, 'utf8'))
    meta5.deletedAt = Date.now() - 32 * MS_PER_DAY
    fs.writeFileSync(meta5Path, JSON.stringify(meta5, null, 2) + '\n', { mode: 0o600 })

    const apiDry = await call(own, 'POST', 'trash/purge', { dryRun: true })
    assert.equal(apiDry.status, 200)
    assert.equal(apiDry.j.dryRun, true)
    assert.ok(apiDry.j.purged.some((x) => x.id === rid5))
    assert.ok(fs.existsSync(trashedRoomPath(H, rid5)))

    const apiPurge = await call(own, 'POST', 'trash/purge', {})
    assert.equal(apiPurge.status, 200)
    assert.ok(apiPurge.j.purged.some((x) => x.id === rid5))
    assert.ok(apiPurge.j.kept.some((x) => x.id === rid2))
    assert.ok(!fs.existsSync(trashedRoomPath(H, rid5)))
    assert.ok(fs.existsSync(trashedRoomPath(H, rid2)))
  } finally {
    killIfAlive(s?.pid)
    await nap(250)
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('CLI offline restore restores room on disk when server is stopped and loads on next startup', { timeout: 30000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-trash-offline-'))
  const PORT = 48971
  const env = {
    ...process.env,
    AGENTTALK_HOME: H,
    AGENTTALK_PORT: String(PORT),
    AGENTTALK_LOCAL_PEERS: 'python',
    AGENTTALK_NO_AUTOUPDATE: '1',
  }
  fs.writeFileSync(path.join(H, 'config.json'), JSON.stringify({ app: D }), { mode: 0o600 })
  let s = spawn(process.execPath, [path.join(D, 'server.mjs')], { env, stdio: 'ignore' })
  try {
    await waitHello(PORT)
    const own = fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim()
    const created = await (await fetch(`http://127.0.0.1:${PORT}/api/rooms`, {
      method: 'POST',
      headers: { 'x-agenttalk': own, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'chat', title: 'Offline Restore Room', who: [{ machine: 'tool', name: 'Claude - off' }] }),
    })).json()
    const rid = created.id
    await fetch(`http://127.0.0.1:${PORT}/api/rooms/${rid}/delete`, {
      method: 'POST',
      headers: { 'x-agenttalk': own, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.ok(fs.existsSync(trashedRoomPath(H, rid)))

    // Stop server, run offline `restore`, restart server, confirm room is active
    killIfAlive(s.pid)
    await nap(300)
    const res = spawnSync(process.execPath, [path.join(D, 'aigit.mjs'), 'restore', rid], { env, encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /오프라인 디스크 복원/)
    assert.ok(fs.existsSync(activeRoomPath(H, rid)))

    s = spawn(process.execPath, [path.join(D, 'server.mjs')], { env, stdio: 'ignore' })
    await waitHello(PORT)
    const list = await (await fetch(`http://127.0.0.1:${PORT}/api/rooms`, { headers: { 'x-agenttalk': own } })).json()
    assert.ok(list.rooms.some((r) => r.id === rid))
  } finally {
    killIfAlive(s?.pid)
    await nap(250)
    fs.rmSync(H, { recursive: true, force: true })
  }
})
