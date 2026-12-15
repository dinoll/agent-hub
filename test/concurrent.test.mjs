// 먼저 받은 사람이 먼저 답한다(12-02): 부름을 받은 참가자는 모두 바로 차례를 받고, 답이 오는 대로 올라간다
import test from 'node:test'
import assert from 'node:assert/strict'
import * as R from '../room.mjs'
const room = () => { const r = R.newChat({ who: [{ name: '가 - 1', machine: 'orca', orca: 'o1' }, { name: '나 - 2', machine: 'orca', orca: 'o2' }, { name: '다 - 3', machine: 'orca', orca: 'o3' }] }); return [r, ...r.people] }
const turn = (r, p) => R.chatWaitFor(r, p).state === 'turn'

test('@all: 모두 바로 차례를 받고, 늦게 답한 사람을 기다리지 않는다', () => {
  const [r, a, b, c] = room()
  R.chatTell(r, '@all 자기소개')
  assert.ok(turn(r, a) && turn(r, b) && turn(r, c))
  R.chatSay(r, c, '다입니다')          // 셋째가 먼저 답해도 바로 올라간다
  R.chatSay(r, a, '가입니다')
  assert.deepEqual(r.messages.filter((m) => m.kind === 'talk').map((m) => m.text), ['다입니다', '가입니다'])
  assert.ok(turn(r, b)); assert.ok(!turn(r, a)); assert.ok(!turn(r, c))
  R.chatPass(r, b); assert.deepEqual(Object.keys(r.active), [])
})

test('부르지 않으면 모두, @이름이면 그 사람만', () => {
  const [r, a, b, c] = room()
  R.chatTell(r, '@나 확인'); assert.ok(turn(r, b) && !turn(r, a) && !turn(r, c))
})

test('답하는 도중 새 글이 오면, 답한 뒤 다시 차례를 받아 새 글을 읽는다', () => {
  const [r, a] = room()
  R.chatTell(r, '@가 첫 질문'); assert.ok(turn(r, a))
  R.chatTell(r, '@가 덧붙임')
  R.chatSay(r, a, '첫 답')
  const w = R.chatWaitFor(r, a); assert.equal(w.state, 'turn'); assert.match(w.text, /덧붙임/)
})

test('에이전트가 @로 부르면 그 사람도 바로 받는다(글 한 번에 HOPS번까지)', () => {
  const [r, a, b] = room()
  R.chatTell(r, '@가 시작'); R.chatSay(r, a, '@나 이어서 해 줘'); assert.ok(turn(r, b))
})

test('답이 없는 사람만 건너뛰고 나머지는 그대로', () => {
  const [r, a, b] = room()
  R.chatTell(r, '@가 @나 확인'); R.chatSay(r, b, '나 답')
  assert.ok(R.chatTick(r, Date.now() + R.TURN_MS + 1000))
  assert.ok(!turn(r, a)); assert.match(r.messages.at(-1).text, /가 - 1 답이 없어 건너뜀/)
})

test('옛 형식(차례 하나 + 기다리는 줄)으로 저장된 방은 남은 줄도 바로 받는다', () => {
  const [r, a, b, c] = room()
  delete r.active; r.turn = a.id; r.turnAt = Date.now(); r.queue = [b.id, c.id]
  R.chatTick(r)
  assert.ok(turn(r, a) && turn(r, b) && turn(r, c))
})
