// P0-5 회귀: mcp.mjs keep()(→ seat-lock.keepSeat)의 plugin-seats-<harness>.json 읽기-수정-쓰기 레이스.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { readEncryptedSeats } from '../keys.mjs'
import { acquireLock, keepSeat, seatsLockPath, withSeatsLock, reapStaleLock } from '../seat-lock.mjs'

const D = path.resolve(import.meta.dirname, '..')
const LOCK_URL = pathToFileURL(path.join(D, 'seat-lock.mjs')).href
const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p0seats-'))

// 자식 프로세스: startAt까지 기다렸다가 자기 좌석 PER개를 연달아 keepSeat (모든 프로세스가 동시에 읽기-수정-쓰기에 돌입)
const CHILD = `
const { keepSeat } = await import(process.argv[1])
const [, , home, file, idx, per, startAt] = process.argv
while (Date.now() < Number(startAt)) {}
for (let j = 0; j < Number(per); j++) keepSeat(home, file, 'room' + (j % 3), 'Claude Code - p' + idx + '-' + j, 'code.' + idx + '.' + j)
`
const runChild = (home, file, idx, per, startAt) =>
  new Promise((res, rej) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', CHILD, LOCK_URL, home, file, String(idx), String(per), String(startAt)], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    c.stderr.on('data', (d) => (err += d))
    c.on('exit', (code) => (code === 0 ? res() : rej(new Error(`child ${idx} exit ${code}: ${err}`))))
  })

test('P0-5: 동시 keepSeat 호출(다중 프로세스)이 좌석을 하나도 잃지 않는다', async () => {
  const H = tmpHome()
  const file = path.join(H, 'plugin-seats-claude.json')
  const N = 10, PER = 6
  const startAt = Date.now() + 1500
  await Promise.all(Array.from({ length: N }, (_, i) => runChild(H, file, i, PER, startAt)))
  const seats = readEncryptedSeats(H, file)
  let count = 0
  for (let i = 0; i < N; i++) for (let j = 0; j < PER; j++) {
    assert.equal(seats['room' + (j % 3)]?.[`Claude Code - p${i}-${j}`], `code.${i}.${j}`, `좌석 유실: p${i}-${j}`)
    count++
  }
  assert.equal(count, N * PER)
  assert.ok(!fs.existsSync(seatsLockPath(H)), '락파일이 해제돼야 함')
  fs.rmSync(H, { recursive: true, force: true })
})

test('P0-5: keepSeat 제거(code 없음)도 다른 좌석을 건드리지 않는다', () => {
  const H = tmpHome()
  const file = path.join(H, 'plugin-seats-claude.json')
  keepSeat(H, file, 'r1', 'A - x', 'c1')
  keepSeat(H, file, 'r1', 'B - x', 'c2')
  keepSeat(H, file, 'r2', 'A - x', 'c3')
  keepSeat(H, file, 'r1', 'A - x', null)
  assert.deepEqual(readEncryptedSeats(H, file), { r1: { 'B - x': 'c2' }, r2: { 'A - x': 'c3' } })
  keepSeat(H, file, 'r1', 'B - x', null)
  assert.deepEqual(readEncryptedSeats(H, file), { r2: { 'A - x': 'c3' } })
  fs.rmSync(H, { recursive: true, force: true })
})

test('P0-5: 락을 다른 살아있는 쪽이 쥐고 있으면 기다리다 시간 초과로 실패한다(덮어쓰지 않음)', () => {
  const H = tmpHome()
  const file = path.join(H, 'plugin-seats-claude.json')
  keepSeat(H, file, 'r1', 'A - x', 'c1')
  const release = acquireLock(seatsLockPath(H))
  assert.throws(() => keepSeat(H, file, 'r1', 'B - x', 'c2', { timeoutMs: 200 }), /락 획득 시간 초과/)
  assert.deepEqual(readEncryptedSeats(H, file), { r1: { 'A - x': 'c1' } })
  release()
  keepSeat(H, file, 'r1', 'B - x', 'c2')
  assert.equal(readEncryptedSeats(H, file).r1['B - x'], 'c2')
  fs.rmSync(H, { recursive: true, force: true })
})

test('P0-5: 죽은 프로세스가 남긴 stale 락은 회수된다', () => {
  const H = tmpHome()
  const file = path.join(H, 'plugin-seats-claude.json')
  fs.writeFileSync(seatsLockPath(H), JSON.stringify({ pid: 2147483646, token: 'dead', createdAt: Date.now() }) + '\n', { mode: 0o600 })
  keepSeat(H, file, 'r1', 'A - x', 'c1', { timeoutMs: 2000 })
  assert.equal(readEncryptedSeats(H, file).r1['A - x'], 'c1')
  assert.ok(!fs.existsSync(seatsLockPath(H)))
  fs.rmSync(H, { recursive: true, force: true })
})

test('P0-5: 만료된 락(내용 없음·오래됨)도 회수된다', () => {
  const H = tmpHome()
  const file = path.join(H, 'plugin-seats-claude.json')
  fs.writeFileSync(seatsLockPath(H), '', { mode: 0o600 })
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(seatsLockPath(H), old, old)
  keepSeat(H, file, 'r1', 'A - x', 'c1', { timeoutMs: 2000 })
  assert.equal(readEncryptedSeats(H, file).r1['A - x'], 'c1')
  fs.rmSync(H, { recursive: true, force: true })
})

test('P0-5: fn이 throw해도 락은 풀린다', () => {
  const H = tmpHome()
  assert.throws(() => withSeatsLock(H, () => { throw new Error('boom') }), /boom/)
  assert.ok(!fs.existsSync(seatsLockPath(H)))
  fs.rmSync(H, { recursive: true, force: true })
})

const DEAD = 2147483646
const writeJson = (p, o) => fs.writeFileSync(p, JSON.stringify(o) + '\n', { mode: 0o600 })

test('P0-5 지적(차단1): 죽은 reaper가 남긴 고아 .reap(mtime은 방금)이 있어도 keepSeat은 타임아웃 없이 진행한다', () => {
  const H = tmpHome()
  const file = path.join(H, 'plugin-seats-claude.json')
  // 죽은 주인의 락 + 죽은 reaper의 .reap. 둘 다 mtime이 최신이라 "나이"로는 만료가 아니다(15초 staleMs 이전).
  writeJson(seatsLockPath(H), { pid: DEAD, token: 'dead-owner', createdAt: Date.now() })
  writeJson(seatsLockPath(H) + '.reap', { pid: DEAD, token: 'dead-reaper', createdAt: Date.now() })
  const t0 = Date.now()
  keepSeat(H, file, 'r1', 'A - x', 'c1', { timeoutMs: 3000 })   // 수정 전: 15초 stale까지 100% 타임아웃
  assert.ok(Date.now() - t0 < 2000, `고아 .reap 때문에 지연됨: ${Date.now() - t0}ms`)
  assert.equal(readEncryptedSeats(H, file).r1['A - x'], 'c1')
  assert.ok(!fs.existsSync(seatsLockPath(H)) && !fs.existsSync(seatsLockPath(H) + '.reap'))
  fs.rmSync(H, { recursive: true, force: true })
})

test('P0-5 지적(차단2): 지연된 reaper는 다른 프로세스가 잡은 활성 .reap을 지우지 않는다', () => {
  const H = tmpHome()
  const lock = seatsLockPath(H), reap = lock + '.reap'
  writeJson(lock, { pid: DEAD, token: 'dead-owner', createdAt: Date.now() })
  const seenInfo = { st: fs.lstatSync(lock), token: 'dead-owner' }
  // A(지연된 reaper)가 .reap을 잡은 뒤 멈춘 사이, 다른 reaper B가 A의 .reap을 만료 회수하고 자기 .reap을 만든 상황
  const B = { pid: process.pid, token: 'reaper-B', createdAt: Date.now() }
  const res = reapStaleLock(lock, seenInfo, 15_000, {
    afterReapAcquired: (p) => { fs.unlinkSync(p); writeJson(p, B) },
  })
  assert.equal(res, true, 'A는 stale 락 회수 자체는 수행')
  assert.ok(fs.existsSync(reap), 'B의 활성 .reap이 A의 finally로 지워졌음')
  assert.equal(JSON.parse(fs.readFileSync(reap, 'utf8')).token, 'reaper-B')
  // 반대로 내 .reap은 정상적으로 지워진다
  writeJson(lock, { pid: DEAD, token: 'dead-2', createdAt: Date.now() })
  fs.unlinkSync(reap)
  assert.equal(reapStaleLock(lock, { st: fs.lstatSync(lock), token: 'dead-2' }, 15_000), true)
  assert.ok(!fs.existsSync(reap), '내 .reap은 해제돼야 함')
  fs.rmSync(H, { recursive: true, force: true })
})

test('P0-5 지적(5): 살아있는 PID의 락은 staleMs(15초)가 지나도 회수되지 않고(liveStaleMs 10분 상한), 죽은 PID 락은 즉시 회수된다', () => {
  const H = tmpHome()
  const file = path.join(H, 'plugin-seats-claude.json')
  writeJson(seatsLockPath(H), { pid: process.pid, token: 'alive', createdAt: Date.now() - 60_000 })
  const old = new Date(Date.now() - 60_000)   // 15초 staleMs보다 오래됨, 10분 상한보다는 최근
  fs.utimesSync(seatsLockPath(H), old, old)
  assert.throws(() => keepSeat(H, file, 'r1', 'A - x', 'c1', { timeoutMs: 200 }), /락 획득 시간 초과/)
  assert.equal(JSON.parse(fs.readFileSync(seatsLockPath(H), 'utf8')).token, 'alive', '살아있는 회전의 락이 회수됨')
  // 10분 상한을 넘기면(PID 재사용 안전망) 회수된다
  const ancient = new Date(Date.now() - 11 * 60_000)
  fs.utimesSync(seatsLockPath(H), ancient, ancient)
  keepSeat(H, file, 'r1', 'A - x', 'c1', { timeoutMs: 2000 })
  assert.equal(readEncryptedSeats(H, file).r1['A - x'], 'c1')
  fs.rmSync(H, { recursive: true, force: true })
})

test('P0-5 지적(4): release()는 락파일이 이미 사라졌거나 inspect가 실패해도 throw하지 않고 원래 예외를 덮지 않는다', () => {
  const H = tmpHome()
  const rel = acquireLock(seatsLockPath(H))
  fs.unlinkSync(seatsLockPath(H))
  assert.doesNotThrow(() => rel())
  // 락 경로가 디렉터리로 바뀌어 읽기가 실패(EISDIR)해도 release는 삼킨다
  const rel2 = acquireLock(seatsLockPath(H))
  fs.unlinkSync(seatsLockPath(H)); fs.mkdirSync(seatsLockPath(H))
  assert.doesNotThrow(() => rel2())
  assert.throws(() => withSeatsLock(H, () => { throw new Error('원래 예외') }, { timeoutMs: 100 }), /락 획득 시간 초과|원래 예외/)
  fs.rmSync(H, { recursive: true, force: true })
})
