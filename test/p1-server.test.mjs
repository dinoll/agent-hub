// P1 회귀(server.mjs): (1) --reload 잔여 레이스 창 (2) PORT.room.null 좌석 (3) view() allowlist.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { rotateParticipantsAndSeats, readEncryptedSeats } from '../keys.mjs'

const D = path.resolve(import.meta.dirname, '..')
const nap = (ms) => new Promise((k) => setTimeout(k, ms))
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.unref(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)) }) })
async function waitHello(port, ms = 10000) {
  const until = Date.now() + ms
  while (Date.now() < until) { try { const r = await fetch(`http://127.0.0.1:${port}/api/hello`); if (r.ok) return await r.json() } catch {} await nap(80) }
  throw new Error('server not ready')
}
function harness() {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p1-'))
  return freePort().then((PORT) => {
    const env = { ...process.env, AGENTTALK_HOME: H, AGENTTALK_PORT: String(PORT), AGENTTALK_LOCAL_PEERS: 'python', AGENTTALK_NO_AUTOUPDATE: '1', AGENTTALK_NO_OFFICE: '1' }
    let err = ''
    const start = () => { err = ''; const c = spawn(process.execPath, [path.join(D, 'server.mjs')], { env, stdio: ['ignore', 'ignore', 'pipe'] }); c.stderr.on('data', (d) => { err += String(d) }); return c }
    const call = async (tok, method, p, body) => {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/${p}`, { method, headers: { 'x-agenttalk': tok, 'content-type': 'application/json' }, body: body !== undefined ? JSON.stringify(body) : undefined })
      return { status: r.status, text: null, j: await r.json().catch(() => ({})) }
    }
    return { H, PORT, start, call, owner: () => fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim(), stderr: () => err }
  })
}

test('P1-1: 회전이 방 파일을 쓴 뒤 SIGHUP 전에 save()가 끼어들어도 새 토큰이 옛 토큰으로 되돌아가지 않는다', { timeout: 60000 }, async () => {
  const h = await harness()
  let s = h.start()
  try {
    await waitHello(h.PORT)
    const created = await h.call(h.owner(), 'POST', 'rooms', { kind: 'chat', title: 'race', who: [{ machine: 'tool', name: 'Claude - racer', harness: 'claude' }] })
    assert.equal(created.status, 200)
    const rid = created.j.id
    const oldTok = created.j.self[0].code.split('.')[2]
    assert.equal((await h.call(oldTok, 'POST', `rooms/${rid}/post`, { text: 'before' })).status, 200)

    // `hub rotate --reload`가 하는 일: 방 파일·좌석 파일을 새 토큰으로 다시 쓴다(서버는 아직 SIGHUP을 못 받음)
    rotateParticipantsAndSeats(h.H, h.PORT)
    const newCode = readEncryptedSeats(h.H, path.join(h.H, 'plugin-seats-claude.json'))[rid]['Claude - racer']
    const newTok = newCode.split('.')[2]
    assert.notEqual(newTok, oldTok)

    // SIGHUP 전에 서버 save()가 끼어든다(방 주인 tell → save)
    assert.equal((await h.call(h.owner(), 'POST', `rooms/${rid}/tell`, { text: 'save in the gap' })).status, 200)
    // 끼어든 save가 디스크의 새 토큰을 옛 토큰으로 덮어쓰지 않았는지: SIGHUP 후에도 새 토큰이 유효해야 한다
    s.kill('SIGHUP'); await nap(400)
    assert.equal((await h.call(newTok, 'POST', `rooms/${rid}/post`, { text: 'after reload' })).status, 200, '새 토큰이 살아 있어야 함')
    assert.equal((await h.call(oldTok, 'POST', `rooms/${rid}/post`, { text: 'old' })).status, 403, '옛 토큰은 거부돼야 함')
    // 서버를 완전히 재기동해도 디스크의 새 토큰이 유지된다
    s.kill('SIGTERM'); await nap(300); s = h.start(); await waitHello(h.PORT)
    assert.equal((await h.call(newTok, 'POST', `rooms/${rid}/post`, { text: 'after restart' })).status, 200)
  } finally { try { s.kill('SIGTERM') } catch {} await nap(250); fs.rmSync(h.H, { recursive: true, force: true }) }
})

test('P1-2: 복호화 실패 좌석은 PORT.room.null 코드를 내보내지 않는다(데스크 초대 hand()·도구 다리)', { timeout: 90000 }, async () => {
  const h = await harness()
  let s = h.start()
  try {
    await waitHello(h.PORT)
    const created = await h.call(h.owner(), 'POST', 'rooms', { kind: 'chat', title: 'nullseat', who: [{ machine: 'tool', name: 'Claude - a', harness: 'claude' }, { machine: 'tool', name: 'Claude - b', harness: 'claude' }] })
    assert.equal(created.status, 200)
    const rid = created.j.id
    // 방 파일에서 두 참가자의 종류를 실제 초대 경로(데스크 hand = local, 도구 다리 = toolrun)로 바꾼다. 토큰 암호문은 그대로(AAD에 machine 없음).
    s.kill('SIGTERM'); await nap(300)
    const f = path.join(h.H, 'rooms', `${rid}.json`)
    const r = JSON.parse(fs.readFileSync(f, 'utf8'))
    r.people[0].machine = 'local'; r.people[0].state = 'invited'; r.people[0].handed = false; r.people[0].leased = 0
    r.people[1].machine = 'toolrun'; r.people[1].state = 'invited'; r.people[1].handed = false
    r.ready = true
    fs.writeFileSync(f, JSON.stringify(r), { mode: 0o600 })
    const codeRe = new RegExp(`\\.${rid}\\.[0-9a-f]{32}`)

    // 대조군: 키가 맞으면 두 경로 모두 정상 코드를 낸다(이게 안 나오면 아래 부정 검증이 의미 없다)
    s = h.start(); await waitHello(h.PORT)
    const okDesk = await h.call(h.owner(), 'GET', 'desk')
    assert.equal(okDesk.status, 200)
    assert.equal(okDesk.j.invites.length, 1, '대조군: 데스크 초대가 나와야 함')
    assert.match(okDesk.j.invites[0].message, codeRe)
    const okTool = await h.call(h.owner(), 'GET', 'toolrun')
    assert.equal(okTool.j.seats.length, 1, '대조군: 도구 다리 좌석이 나와야 함')
    assert.match(okTool.j.seats[0].code, codeRe)

    // 다른 vault.key로 바꿔 재기동 → 토큰 복호화 실패(p.token = null)
    s.kill('SIGTERM'); await nap(300)
    const r2 = JSON.parse(fs.readFileSync(f, 'utf8')); for (const p of r2.people) { p.leased = 0; p.handed = false }   // 대조군 호출이 건 30초 대여를 풀어 hand()가 후보로 보게 한다
    fs.writeFileSync(f, JSON.stringify(r2), { mode: 0o600 })
    fs.writeFileSync(path.join(h.H, 'vault.key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 })
    s = h.start(); await waitHello(h.PORT)
    assert.match(h.stderr(), /복호화 실패/)
    const desk = await h.call(h.owner(), 'GET', 'desk')   // 낼 초대가 없으면 25초 뒤 빈 목록
    assert.equal(desk.status, 200)
    assert.deepEqual(desk.j.invites, [], '토큰 없는 참가자는 데스크 초대에 없어야 함')
    assert.ok(!JSON.stringify(desk.j).includes('.null'))
    const bridge = await h.call(h.owner(), 'GET', 'toolrun')
    assert.equal(bridge.status, 200)
    assert.deepEqual(bridge.j.seats, [], '토큰 없는 좌석은 도구 다리 목록에 없어야 함')
    assert.ok(!JSON.stringify(bridge.j).includes('.null'))
  } finally { try { s.kill('SIGTERM') } catch {} await nap(250); fs.rmSync(h.H, { recursive: true, force: true }) }
})

test('P1-3: view()는 allowlist — 방 파일에 낯선 내부 필드가 생겨도 API로 나가지 않는다', { timeout: 60000 }, async () => {
  const h = await harness()
  let s = h.start()
  try {
    await waitHello(h.PORT)
    const created = await h.call(h.owner(), 'POST', 'rooms', { kind: 'chat', title: 'allow', who: [{ machine: 'tool', name: 'Claude - a', harness: 'claude' }] })
    const rid = created.j.id
    s.kill('SIGTERM'); await nap(300)
    const f = path.join(h.H, 'rooms', `${rid}.json`)
    const r = JSON.parse(fs.readFileSync(f, 'utf8'))
    r.internalSecretField = 'LEAK-ROOM'; r.people[0].internalPersonField = 'LEAK-PERSON'
    fs.writeFileSync(f, JSON.stringify(r), { mode: 0o600 })
    s = h.start(); await waitHello(h.PORT)
    for (const view of [(await h.call(h.owner(), 'GET', `rooms/${rid}`)).j]) {
      const text = JSON.stringify(view)
      assert.ok(!text.includes('LEAK-ROOM') && !text.includes('LEAK-PERSON'), '낯선 필드가 노출됨')
      assert.ok(!('token' in view.people[0]) && !('_rawToken' in view.people[0]))
      assert.equal(view.id, rid); assert.equal(view.title, 'allow'); assert.equal(view.people[0].name, 'Claude - a'); assert.ok(view.people[0].state)
      assert.ok(Array.isArray(view.messages) && 'turnName' in view && Array.isArray(view.typing))
    }
  } finally { try { s.kill('SIGTERM') } catch {} await nap(250); fs.rmSync(h.H, { recursive: true, force: true }) }
})
