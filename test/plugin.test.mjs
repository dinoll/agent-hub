// 플러그인 참가자(12-01) 보안 회귀: 맥가이버 검수 높음 1·2·3, 중간 1
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn, execFileSync } from 'node:child_process'
import * as R from '../room.mjs'
const D = path.resolve(import.meta.dirname, '..'), nap = (ms) => new Promise((k) => setTimeout(k, ms))

test('tool 참가자는 차례 줄에 들지 않고, 주인 글은 이름이 아니라 종류로 가린다', () => {
  const r = R.newChat({ who: [{ name: '카맥 - x', machine: 'orca', orca: 'a' }, { name: 'Codex - 주최자', machine: 'tool' }] }); const [k, c] = r.people
  R.chatTell(r, '모두'); assert.equal(r.turn, k.id); assert.ok(!r.queue.includes(c.id))
  R.chatWaitFor(r, k); R.chatSay(r, k, 'ok')   // 진짜 주인 글(모두)은 읽음
  r.messages.push({ n: 99, from: '주최자', by: c.id, text: '가짜 주인', kind: 'talk', at: Date.now() })   // 이름만 주최자인 글
  R.chatPost(r, c, '@카맥 확인')
  const x = R.chatWaitFor(r, k); assert.equal(x.state, 'turn')
  assert.ok(!x.msgs.some((m) => m.from === 'owner')); assert.ok(!/\[방 주인\]/.test(x.text))
})

test('플러그인 열쇠: 예약 이름·남의 이름 거부, 플러그인 방만 보기, 방금 더한 코드만, 주인 동작 막힘', { timeout: 60000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'aigit-p-')), PORT = 48975
  const s = spawn('node', [path.join(D, 'server.mjs')], { env: { ...process.env, AGENTTALK_HOME: H, AGENTTALK_NO_OFFICE: '1', AGENTTALK_NO_AUTOUPDATE: '1', AGENTTALK_LOCAL_PEERS: 'python', AGENTTALK_PORT: String(PORT) }, stdio: 'ignore' })
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${PORT}/api/hello`); break } catch { await nap(100) } }
    const own = fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim(), plug = fs.readFileSync(path.join(H, 'plugin.token'), 'utf8').trim()
    assert.notEqual(own, plug)
    const call = async (tok, m, p, b) => { const r = await fetch(`http://127.0.0.1:${PORT}/api/${p}`, { method: m, headers: { 'x-agenttalk': tok }, body: b && JSON.stringify(b) }); return { status: r.status, j: await r.json() } }
    // 주인이 연 방(피클 1:1 같은 방): 플러그인은 목록에도 없고 읽기·더하기 403
    const ownRoom = (await call(own, 'POST', 'rooms', { kind: 'chat', who: [{ machine: 'tool', name: '주인시험 - a' }] })).j
    assert.equal((await call(plug, 'GET', `rooms/${ownRoom.id}`)).status, 403)
    assert.ok(!(await call(plug, 'GET', 'rooms')).j.rooms.some((r) => r.id === ownRoom.id))
    assert.equal((await call(plug, 'POST', `rooms/${ownRoom.id}/add`, { who: [{ machine: 'tool', name: 'Kimi - x' }] })).status, 403)
    // 예약 이름 거부
    assert.equal((await call(plug, 'POST', 'rooms', { kind: 'chat', who: [{ machine: 'tool', name: '주최자' }] })).status, 400)
    assert.equal((await call(plug, 'POST', 'rooms', { kind: 'chat', who: [{ machine: 'tool', name: '방 주인 - x' }] })).status, 400)
    // 플러그인이 연 방: 볼 수 있고, 다른 도구가 들어오면 그 도구 코드만 받는다
    const pr = (await call(plug, 'POST', 'rooms', { kind: 'chat', title: '제목 있는 회의', who: [{ machine: 'tool', name: 'Codex - a' }] })).j
    assert.equal(pr.title, '제목 있는 회의')
    assert.equal(pr.self.length, 1)
    const add = (await call(plug, 'POST', `rooms/${pr.id}/add`, { who: [{ machine: 'tool', name: 'Kimi - a' }] })).j
    assert.deepEqual(add.self.map((x) => x.name), ['Kimi - a'])
    assert.equal((await call(plug, 'POST', `rooms/${pr.id}/add`, { who: [{ machine: 'tool', name: 'Codex - a' }] })).j.self.length, 0)   // 이미 있는 이름은 코드 다시 안 줌
    assert.equal((await call(plug, 'POST', `rooms/${pr.id}/add`, { who: [{ machine: 'orca', key: 'x' }] })).status, 403)   // 자기 자신만
    for (const act of ['tell', 'delete', 'kick', 'rename', 'archive', 'plugins']) assert.equal((await call(plug, 'POST', `rooms/${pr.id}/${act}`, { text: 'x' })).status, 403, act)
    // 플러그인이 연 방도 방 주인이 닫으면 닫힌다
    await call(own, 'POST', `rooms/${pr.id}/plugins`, { on: false }); assert.equal((await call(plug, 'GET', `rooms/${pr.id}`)).status, 403)
    // 첨부 올리기 검증(첨부 검수 중간 2): 정수 아닌 조각 번호, 점 없는 이름, 조각 수 바뀜, 플러그인 열쇠 거부
    assert.equal((await call(own, 'POST', 'upload', { id: 'a1b2c3d4e5f60718', i: 0.5, n: 2, name: 'a.txt', b64: 'eA==' })).status, 400)
    assert.equal((await call(own, 'POST', 'upload', { id: 'a1b2c3d4e5f60718', i: 0, n: 1, name: 'pdf', b64: 'eA==' })).status, 400)
    assert.equal((await call(own, 'POST', 'upload', { id: 'a1b2c3d4e5f60719', i: 0, n: 2, name: 'a.txt', b64: 'eA==' })).status, 200)
    assert.equal((await call(own, 'POST', 'upload', { id: 'a1b2c3d4e5f60719', i: 1, n: 3, name: 'a.txt', b64: 'eA==' })).status, 400)
    assert.equal((await call(plug, 'POST', 'upload', { id: 'a1b2c3d4e5f6071a', i: 0, n: 1, name: 'a.txt', b64: 'eA==' })).status, 403)
    const okUp = (await call(own, 'POST', 'upload', { id: 'a1b2c3d4e5f6071b', i: 0, n: 1, name: 'a.txt', b64: 'eA==' })).j
    const got = await fetch(`http://127.0.0.1:${PORT}/api/media/${okUp.media}`, { headers: { 'x-agenttalk': own } })
    assert.equal(got.headers.get('content-disposition'), 'attachment'); assert.match(got.headers.get('content-security-policy') || '', /sandbox/)
    // 방 주인이 연 방을 플러그인에 열면 볼 수 있다
    await call(own, 'POST', `rooms/${ownRoom.id}/plugins`, { on: true })
    assert.equal((await call(plug, 'GET', `rooms/${ownRoom.id}`)).status, 200)
  } finally { s.kill(); await nap(200); fs.rmSync(H, { recursive: true, force: true }) }
})

test('chatAdd matcher: 웹 손님과 플러그인 참가자는 이름이 같아도 서로의 자리를 되살리지 않는다', () => {
  const r = R.newChat({ who: [{ name: '키링 (웹)', machine: 'tool', harness: 'tool', mux: '플러그인' }] })
  R.chatLeave(r, r.people[0], '내보냄')
  const added = R.chatAdd(r, { name: '키링 (웹)', machine: 'tool', harness: 'keyring', mux: '웹 연결' }, (x) => x.mux === '웹 연결')
  assert.ok(added)
  assert.equal(added.mux, '웹 연결')
  assert.equal(r.people.length, 2)
  assert.equal(r.people[0].state, 'left')
})

test('웹 손님 글: @로 부른 참가자만 깨우고, 서로 부르기는 HOPS에서 멈춘다(12-03)', () => {
  const r = R.newChat({ who: [{ name: '카맥 - x', machine: 'orca', orca: 'a' }, { name: '이음 - y', machine: 'orca', orca: 'b' }] }); const [k, y] = r.people
  const g = R.chatAdd(r, { key: 'tool:닷츠 (웹)', name: '닷츠 (웹)', machine: 'tool', harness: 'dots', mux: '웹 연결' }, () => false)
  R.chatPost(r, g, '그냥 한 말', { wake: 'hops' }); assert.equal(r.turn, null)
  R.chatPost(r, g, '@카맥 확인해 줘', { wake: 'hops' }); assert.equal(r.turn, k.id); assert.ok(!(r.active || {})[y.id])
  const before = r.hops; for (let i = 0; i < 20; i++) R.chatPost(r, g, '@카맥 또', { wake: 'hops' })
  assert.ok(r.hops <= R.HOPS && r.hops >= before)
})
