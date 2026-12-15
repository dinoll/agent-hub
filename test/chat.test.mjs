// 대화 방식(2026-12-01): 진행자 없음, 1명도 가능, 주인 글 → 지목 또는 전원 차례, @ 부르기는 주인 글 한 번에 HOPS번까지
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as R from '../room.mjs'
const mk = (who) => R.newChat({ who })
test('한 명 대화: 주인 글 → 그 에이전트 차례 → 답하면 쉼', () => {
  const r = mk([{ name: '카맥 - 코어 개발', machine: 'local' }]); const [a] = r.people
  R.chatTell(r, '안녕'); assert.equal(r.turn, null)   // 아직 안 들어옴: 기다림
  R.chatJoin(r, a); assert.equal(r.turn, a.id)
  assert.equal(R.chatWaitFor(r, a).state, 'turn')
  R.chatSay(r, a, '네'); assert.equal(r.turn, null); assert.equal(r.status, 'talking')
})
test('오르카 참가자는 처음부터 들어온 상태, 지목하면 그 사람만', () => {
  const r = mk([{ name: '맥가이버 - 정비사', machine: 'orca', orca: 'x' }, { name: '파인만 - 리서치', machine: 'orca', orca: 'y' }]); const [m, f] = r.people
  assert.equal(m.state, 'joined')
  R.chatTell(r, '@파인만 조사해 줘'); assert.equal(r.turn, f.id); R.chatSay(r, f, '했습니다'); assert.equal(r.turn, null)
  R.chatTell(r, '둘 다 의견'); assert.equal(r.turn, m.id); R.chatPass(r, m); assert.equal(r.turn, f.id)
})
test('에이전트끼리 @ 부르기는 HOPS번까지만', () => {
  const r = mk([{ name: 'A - x', machine: 'orca', orca: 'a' }, { name: 'B - y', machine: 'orca', orca: 'b' }]); const [a, b] = r.people
  R.chatTell(r, '@A 시작')
  let n = 0
  while (r.turn && n < 50) { const p = r.turn === a.id ? a : b; R.chatSay(r, p, p === a ? '@B 너 차례' : '@A 너 차례'); n++ }
  assert.equal(n, R.HOPS + 1)
})
test('차례 시간이 지나면 건너뛰고 내보내지 않음', () => {
  const r = mk([{ name: 'A - x', machine: 'orca', orca: 'a' }]); const [a] = r.people
  R.chatTell(r, '질문'); assert.equal(r.turn, a.id)
  assert.ok(R.chatTick(r, Date.now() + R.TURN_MS + 1)); assert.equal(r.turn, null); assert.equal(a.state, 'joined')
})
test('나간 사람은 다음 글에서 빠짐', () => {
  const r = mk([{ name: 'A - x', machine: 'orca', orca: 'a' }, { name: 'B - y', machine: 'orca', orca: 'b' }]); const [a, b] = r.people
  R.chatLeave(r, a); R.chatTell(r, '모두'); assert.equal(r.turn, b.id); R.chatSay(r, b, 'ok'); assert.equal(r.turn, null)
})
test('내보내기: 차례 중인 사람을 빼면 다음 사람에게 넘어가고, 빠진 사람은 done을 받음(12-01)', () => {
  const r = mk([{ name: 'A - x', machine: 'orca', orca: 'a' }, { name: 'B - y', machine: 'orca', orca: 'b' }]); const [a, b] = r.people
  R.chatTell(r, '모두'); assert.equal(r.turn, a.id)
  R.chatLeave(r, a, '내보냄'); assert.equal(r.turn, b.id); assert.equal(R.chatWaitFor(r, a).state, 'done')
  R.chatJoin(r, a); assert.equal(a.state, 'left')   // 다시 기다려도 돌아오지 않음
})
test('기존 방에 더하기: 새 사람은 최근 20개만, 나간 사람은 다시 들어오고, 이미 있는 사람은 그대로(12-01)', () => {
  const r = mk([{ name: 'A - x', machine: 'orca', orca: 'a' }]); const [a] = r.people
  for (let i = 0; i < 30; i++) { R.chatTell(r, 'm' + i); R.chatSay(r, a, 'r' + i) }
  const b = R.chatAdd(r, { name: 'B - y', machine: 'orca', orca: 'b' }); assert.equal(b.state, 'joined'); assert.ok(r.messages.length - b.seen <= 21)
  assert.equal(R.chatAdd(r, { name: 'B - y', machine: 'orca', orca: 'b' }), null)
  R.chatLeave(r, b, '내보냄'); assert.equal(R.chatAdd(r, { name: 'B - y', machine: 'orca', orca: 'b' }).state, 'joined'); assert.equal(r.people.length, 2)
  R.chatTell(r, '@B 안녕'); assert.equal(r.turn, b.id)
})
test('@이름은 정확히', () => {
  const r = mk(['페퍼 - 모더레이터', '페퍼 M1 - 모더레이터', '카맥 - 코어'].map((name) => ({ name, machine: 'local' })))
  r.people.forEach((p) => (p.state = 'joined'))
  assert.deepEqual(R.called(r, '@페퍼 M1 어때'), [r.people[1].id])
  assert.deepEqual(R.called(r, '@페퍼님, @카맥은?'), [r.people[0].id, r.people[2].id])
  assert.deepEqual(R.called(r, '@페퍼제로'), [])
})
test('긴 글은 거절하고 차례를 지킨다', () => {
  const r = mk([{ name: 'A - x', machine: 'orca', orca: 'a' }]); const [a] = r.people
  R.chatTell(r, '질문'); assert.equal(r.turn, a.id)
  assert.throws(() => R.chatSay(r, a, 'x'.repeat(6001)))
  assert.equal(r.turn, a.id)
})
