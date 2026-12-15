// P0-4 regression test: delete handler moves room to trash BEFORE finishing/notifying/deleting from memory.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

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

test('P0-4: failed moveRoomToTrash keeps room usable with no delete notice; retry succeeds with normal finish+waiter notice', { timeout: 60000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p0-delete-'))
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
    const call = async (method, p, body, tok = own) => {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/${p}`, {
        method,
        headers: { 'x-agenttalk': tok, 'content-type': 'application/json' },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      return { status: r.status, j: await r.json().catch(() => ({})) }
    }

    // 1. Create a room and post a message
    const created = await call('POST', 'rooms', {
      kind: 'chat',
      title: 'Delete Order Test',
      who: [{ machine: 'tool', name: 'Claude - del-test', harness: 'claude' }],
    })
    assert.equal(created.status, 200)
    const rid = created.j.id
    const pid = created.j.people[0].id
    const partTok = created.j.self[0].code.split('.')[2]
    assert.equal((await call('POST', `rooms/${rid}/tell`, { text: 'important message' })).status, 200)

    const activeFile = path.join(H, 'rooms', `${rid}.json`)
    const trashTarget = path.join(H, 'trash', 'rooms', `${rid}.json`)
    const trashMeta = path.join(H, 'trash', 'rooms', `${rid}.meta.json`)
    assert.ok(fs.existsSync(activeFile))

    // Start a live /wait request to verify waiters are NOT closed on failed delete,
    // and ARE closed with state='done' once delete succeeds.
    let waitSettled = false
    const waitPromise = fetch(`http://127.0.0.1:${PORT}/api/rooms/${rid}/wait`, {
      headers: { 'x-agenttalk': partTok },
    }).then(async (r) => {
      waitSettled = true
      return { status: r.status, j: await r.json().catch(() => ({})) }
    })
    await nap(150)
    assert.equal(waitSettled, false, 'waiter must be parked before delete attempt')

    // 2. Place a non-empty directory at the trash destination so fs.renameSync fails with EISDIR (even as root!)
    fs.mkdirSync(trashTarget, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(trashTarget, 'blocker'), 'x', { mode: 0o600 })

    // 3. Attempt delete -> must fail without dropping room, finishing it, or posting delete notice
    const failedDel = await call('POST', `rooms/${rid}/delete`, {})
    assert.notEqual(failedDel.status, 200, 'delete must fail when moveRoomToTrash throws')

    // Wait briefly to confirm waiter was NOT bumped with done
    await nap(150)
    assert.equal(waitSettled, false, 'failed delete must NOT bump/close waiting participants')

    // Memory and disk MUST remain consistent and room MUST remain active/usable with no delete announcement
    assert.ok(fs.existsSync(activeFile), 'active room file must remain on disk after failed trash move')
    const listAfterFail = await call('GET', 'rooms')
    assert.equal(listAfterFail.status, 200)
    assert.ok(listAfterFail.j.rooms.some((r) => r.id === rid), 'room must remain in memory list after failed trash move')

    const getAfterFail = await call('GET', `rooms/${rid}`)
    assert.equal(getAfterFail.status, 200, 'GET /api/rooms/:id must still succeed after failed trash move')
    assert.equal(getAfterFail.j.status, 'talking', 'room status must remain talking (not done) after failed delete')
    assert.equal(getAfterFail.j.endedAt ?? null, null, 'endedAt must remain unset after failed delete')
    assert.ok(getAfterFail.j.messages.some((m) => m.text === 'important message'))
    assert.equal(
      getAfterFail.j.messages.some((m) => String(m.text || '').includes('주최자가 방을 지웠습니다')),
      false,
      'failed delete must NOT post delete announcement',
    )

    const diskAfterFail = JSON.parse(fs.readFileSync(activeFile, 'utf8'))
    assert.equal(diskAfterFail.status, 'talking', 'disk room status must remain talking after failed delete')
    assert.equal(
      diskAfterFail.messages.some((m) => String(m.text || '').includes('주최자가 방을 지웠습니다')),
      false,
      'disk room must NOT contain delete announcement after failed delete',
    )

    // Verify room stays directly usable without reopening (reinvite rejects status==='done'; participant post works)
    const reinviteAfterFail = await call('POST', `rooms/${rid}/reinvite`, { pid })
    assert.equal(reinviteAfterFail.status, 200, 'reinvite must succeed because room is still active (not done)')
    const postAfterFail = await call('POST', `rooms/${rid}/post`, { text: 'still usable after failed delete' }, partTok)
    assert.equal(postAfterFail.status, 200, 'participant post must succeed after failed delete')
    const tellAfterFail = await call('POST', `rooms/${rid}/tell`, { text: 'owner follow-up' })
    assert.equal(tellAfterFail.status, 200, 'owner tell must succeed after failed delete')

    // 4. Remove the blocker and retry delete -> must now succeed cleanly with identical success behavior
    fs.rmSync(trashTarget, { recursive: true, force: true })
    const okDel = await call('POST', `rooms/${rid}/delete`, {})
    assert.equal(okDel.status, 200)
    assert.equal(okDel.j.ok, true)
    assert.equal(okDel.j.trashed, true)
    assert.equal(okDel.j.id, rid)

    // Waiting participant must now receive done notice
    const waitRes = await waitPromise
    assert.equal(waitRes.status, 200)
    assert.equal(waitRes.j.state, 'done', 'successful delete must notify waiting participants with done')

    // Room must now be gone from active memory + active disk, and present in trash with final finished state
    assert.equal(fs.existsSync(activeFile), false)
    assert.equal(fs.existsSync(trashTarget), true)
    assert.equal(fs.existsSync(trashMeta), true)
    assert.equal((await call('GET', `rooms/${rid}`)).status, 404)
    const listAfterOk = await call('GET', 'rooms')
    assert.equal(listAfterOk.j.rooms.some((r) => r.id === rid), false)
    const trashList = await call('GET', 'trash')
    assert.ok(trashList.j.rooms.some((r) => r.id === rid))

    const trashedRoom = JSON.parse(fs.readFileSync(trashTarget, 'utf8'))
    assert.equal(trashedRoom.status, 'done', 'trashed room file should record done status on successful delete')
    assert.ok(
      trashedRoom.messages.some((m) => m.text === '주최자가 방을 지웠습니다.'),
      'trashed room file should contain delete note on successful delete',
    )
    const trashedMetaObj = JSON.parse(fs.readFileSync(trashMeta, 'utf8'))
    assert.equal(trashedMetaObj.status, 'done')
    assert.equal(trashedMetaObj.messageCount, trashedRoom.messages.length)
  } finally {
    try { s.kill('SIGTERM') } catch {}
    await nap(250)
    fs.rmSync(H, { recursive: true, force: true })
  }
})
