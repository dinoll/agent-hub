// P1 회귀: (4) restart 모드에서 좌석 락 실패·회전 실패 시 서버가 다운 상태로 남지 않음 (5) 비동기 좌석 락은 이벤트 루프를 막지 않음.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { rotateHub, findServerPid } from '../rotate.mjs'
import { acquireLock, keepSeatAsync, seatsLockPath } from '../seat-lock.mjs'
import { readSeatsPreservingRaw } from '../seat-lock.mjs'

const D = path.resolve(import.meta.dirname, '..')
const nap = (ms) => new Promise((k) => setTimeout(k, ms))
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.unref(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)) }) })
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
async function waitHello(port, ms = 10000) {
  const until = Date.now() + ms
  while (Date.now() < until) { try { const r = await fetch(`http://127.0.0.1:${port}/api/hello`); if (r.ok) return true } catch {} await nap(80) }
  return false
}
function spawnServer(H, PORT) {
  return spawn(process.execPath, [path.join(D, 'server.mjs')], { env: { ...process.env, AGENTTALK_HOME: H, AGENTTALK_PORT: String(PORT), AGENTTALK_LOCAL_PEERS: 'python', AGENTTALK_NO_AUTOUPDATE: '1', AGENTTALK_NO_OFFICE: '1' }, stdio: 'ignore' })
}
function killByPidFile(H) { try { process.kill(Number(fs.readFileSync(path.join(H, 'server.pid'), 'utf8').trim()), 'SIGTERM') } catch {} }

test('P1-4: 좌석 락을 못 잡으면 서버를 내리기 전에 실패한다(서버는 계속 떠 있음)', { timeout: 60000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p1rot-')), PORT = await freePort()
  const srv = spawnServer(H, PORT)
  const hold = acquireLock(seatsLockPath(H))   // 다른 세션이 좌석 락을 쥐고 있는 상태
  try {
    assert.ok(await waitHello(PORT), '서버 기동')
    const pid = findServerPid(H, D); assert.equal(pid, srv.pid)
    await assert.rejects(rotateHub({ home: H, port: PORT, dir: D, mode: 'restart', seatsLockTimeoutMs: 300 }), (e) => e.code === 'ELOCKTIMEOUT')
    assert.ok(alive(srv.pid), '락 실패로 서버가 SIGTERM을 받으면 안 됨')
    assert.ok(await waitHello(PORT, 2000), '서버가 계속 응답해야 함')
  } finally { hold(); srv.kill('SIGTERM'); await nap(300); fs.rmSync(H, { recursive: true, force: true }) }
})

test('P1-4: 서버를 내린 뒤 회전이 실패하면 서버를 다시 올리고 실패를 그대로 던진다', { timeout: 60000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p1rot-')), PORT = await freePort()
  const srv = spawnServer(H, PORT)
  try {
    assert.ok(await waitHello(PORT))
    fs.writeFileSync(path.join(H, 'rooms', 'broken.json'), '{ not json', { mode: 0o600 })   // 참가자 회전에서 JSON.parse가 터진다
    await assert.rejects(rotateHub({ home: H, port: PORT, dir: D, mode: 'restart' }), /JSON|Unexpected|position/i)
    assert.ok(!alive(srv.pid), '원래 서버는 내려갔다')
    assert.ok(await waitHello(PORT, 10000), '회전 실패 후에도 서버가 다시 떠 있어야 함')
    assert.ok(!fs.existsSync(seatsLockPath(H)), '좌석 락이 풀려 있어야 함')
  } finally { killByPidFile(H); try { srv.kill('SIGTERM') } catch {} await nap(400); fs.rmSync(H, { recursive: true, force: true }) }
})

test('P1-5: 좌석 락 대기 중에도 이벤트 루프가 돈다(keepSeatAsync) + mcp.mjs는 동기 락을 쓰지 않는다', { timeout: 30000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p1mcp-'))
  const file = path.join(H, 'plugin-seats-claude.json')
  const release = acquireLock(seatsLockPath(H))
  let ticks = 0
  const iv = setInterval(() => { ticks++ }, 20)
  try {
    const p = keepSeatAsync(H, file, 'room1', 'Claude - x', '1.room1.tok')
    setTimeout(release, 700)   // 락을 700ms 뒤에 푼다
    const t0 = Date.now()
    await p
    assert.ok(Date.now() - t0 >= 600, '락이 풀릴 때까지 기다렸다')
    assert.ok(ticks >= 15, `대기 중 이벤트 루프가 돌아야 함 (ticks=${ticks})`)   // 막혔다면 ≈0
    assert.equal(readSeatsPreservingRaw(H, file).plain.room1['Claude - x'], '1.room1.tok')
    await keepSeatAsync(H, file, 'room1', 'Claude - x', null)
    assert.deepEqual(readSeatsPreservingRaw(H, file).plain, {})
    // 기한 초과는 비동기로도 ELOCKTIMEOUT
    const hold = acquireLock(seatsLockPath(H))
    await assert.rejects(keepSeatAsync(H, file, 'r', 'n', 'c', { timeoutMs: 150 }), (e) => e.code === 'ELOCKTIMEOUT')
    hold()
  } finally { clearInterval(iv); release(); fs.rmSync(H, { recursive: true, force: true }) }
  const src = fs.readFileSync(path.join(D, 'mcp.mjs'), 'utf8')
  assert.match(src, /keepSeatAsync/); assert.doesNotMatch(src, /\bkeepSeat\b(?!Async)/); assert.doesNotMatch(src, /Atomics\.wait|spawnSync\([^)]*sleep/)
})
