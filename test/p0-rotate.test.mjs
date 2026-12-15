// P0-3 회귀: rotate.mjs — 서버 가동 중 --reload/--no-restart 위험 조합 거부, 회전 동시 실행 락, 좌석 락.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { rotateHub, parseRotateArgs } from '../rotate.mjs'
import { acquireLock, rotateLockPath, seatsLockPath } from '../seat-lock.mjs'

const D = path.resolve(import.meta.dirname, '..')
const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p0rot-'))
const snap = (H) => Object.fromEntries(fs.readdirSync(H).filter((f) => !f.endsWith('.lock')).sort().map((f) => [f, fs.statSync(path.join(H, f)).isFile() ? fs.readFileSync(path.join(H, f), 'utf8') : '<dir>']))

// findServerPid가 "가동 중 서버"로 인식하도록 cmdline에 server.mjs가 들어간 가짜 프로세스를 띄우고 server.pid에 기록
async function fakeServer(H) {
  const script = path.join(H, 'server.mjs')
  fs.writeFileSync(script, 'setInterval(() => {}, 1e6)\n')
  const c = spawn(process.execPath, [script], { stdio: 'ignore' })
  fs.writeFileSync(path.join(H, 'server.pid'), String(c.pid))
  await new Promise((k) => setTimeout(k, 150))
  return c
}

test('P0-3: 서버 가동 중 --no-restart(disk 모드)는 아무것도 바꾸기 전에 거부된다', async () => {
  const H = tmpHome()
  const srv = await fakeServer(H)
  try {
    // 키 파일이 이미 있는 상태에서 회전 시도 → 파일이 전혀 바뀌지 않아야 한다
    await rotateHub({ home: H, port: 1, dir: D, mode: 'disk' }).then(
      () => assert.fail('가동 중 disk 회전이 허용됨'),
      (e) => assert.match(e.message, /--no-restart.*쓸 수 없습니다.*restart 모드/s),
    )
    assert.ok(!fs.existsSync(path.join(H, 'owner.token')), '거부 전에 키를 쓰면 안 됨')
    assert.ok(!fs.existsSync(path.join(H, 'vault.key')))
    assert.ok(!fs.existsSync(rotateLockPath(H)), '거부 후 회전 락 해제')
  } finally { srv.kill() }
  fs.rmSync(H, { recursive: true, force: true })
})

test('P0-3: 서버 가동 중 --rekey-vault --reload 조합은 거부되고 vault.key·방 파일은 그대로다', async () => {
  const H = tmpHome()
  fs.mkdirSync(path.join(H, 'rooms'), { mode: 0o700 })
  fs.writeFileSync(path.join(H, 'vault.key'), 'a'.repeat(64), { mode: 0o600 })
  fs.writeFileSync(path.join(H, 'rooms', 'r1.json'), '{"id":"r1","people":[]}')
  const before = snap(H)
  const srv = await fakeServer(H)
  const beforeWithSrv = { ...before, 'server.mjs': fs.readFileSync(path.join(H, 'server.mjs'), 'utf8'), 'server.pid': fs.readFileSync(path.join(H, 'server.pid'), 'utf8'), rooms: '<dir>' }
  try {
    await rotateHub({ home: H, port: 1, dir: D, mode: 'reload', rekeyVault: true }).then(
      () => assert.fail('가동 중 rekey+reload가 허용됨'),
      (e) => assert.match(e.message, /--rekey-vault.*--reload.*restart 모드/s),
    )
    assert.deepEqual(snap(H), beforeWithSrv)
    assert.equal(fs.readFileSync(path.join(H, 'vault.key'), 'utf8'), 'a'.repeat(64))
    assert.equal(fs.readFileSync(path.join(H, 'rooms', 'r1.json'), 'utf8'), '{"id":"r1","people":[]}')
  } finally { srv.kill() }
  fs.rmSync(H, { recursive: true, force: true })
})

test('P0-3: --reload인데 서버가 없으면 키를 바꾸기 전에 실패한다', async () => {
  const H = tmpHome()
  await assert.rejects(rotateHub({ home: H, port: 1, dir: D, mode: 'reload' }), /실행 중인 서버 PID/)
  assert.ok(!fs.existsSync(path.join(H, 'owner.token')), '실패했는데 키가 회전돼 있으면 안 됨')
  fs.rmSync(H, { recursive: true, force: true })
})

test('P0-3: --rekey-vault + --skip-participants는 거부된다(방 토큰·좌석 복호화 불가 방지)', async () => {
  const H = tmpHome()
  await assert.rejects(rotateHub({ home: H, port: 1, dir: D, mode: 'disk', rekeyVault: true, skipParticipants: true }), /--skip-participants/)
  assert.ok(!fs.existsSync(path.join(H, 'vault.key')))
  fs.rmSync(H, { recursive: true, force: true })
})

test('P0-3: 서버가 없으면 disk 모드·rekey-vault 회전은 정상 동작하고 락이 해제된다', async () => {
  const H = tmpHome()
  const r1 = await rotateHub({ home: H, port: 1, dir: D, mode: 'disk' })
  assert.equal(r1.mode, 'disk')
  assert.equal(r1.rotatedKeys.length, 3)
  const vk1 = fs.readFileSync(path.join(H, 'vault.key'), 'utf8')
  const r2 = await rotateHub({ home: H, port: 1, dir: D, mode: 'disk', rekeyVault: true })
  assert.equal(r2.rekeyedVault, true)
  assert.notEqual(fs.readFileSync(path.join(H, 'vault.key'), 'utf8'), vk1)
  assert.ok(!fs.existsSync(rotateLockPath(H)) && !fs.existsSync(seatsLockPath(H)))
  fs.rmSync(H, { recursive: true, force: true })
})

test('P0-3: 이미 다른 회전이 진행 중이면 즉시 거부하고 그 락을 건드리지 않는다', async () => {
  const H = tmpHome()
  const release = acquireLock(rotateLockPath(H))
  await assert.rejects(rotateHub({ home: H, port: 1, dir: D, mode: 'disk' }), /다른 hub rotate가 진행 중/)
  assert.ok(fs.existsSync(rotateLockPath(H)), '남의 락을 지우면 안 됨')
  assert.ok(!fs.existsSync(path.join(H, 'owner.token')))
  release()
  await rotateHub({ home: H, port: 1, dir: D, mode: 'disk' })
  fs.rmSync(H, { recursive: true, force: true })
})

test('P0-3: 좌석 락을 다른 프로세스가 쥐고 있으면 회전은 풀릴 때까지 기다린 뒤 진행한다', async () => {
  const H = tmpHome()
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
const { acquireLock } = await import(process.argv[1])
const rel = acquireLock(process.argv[2]); console.log('held')
setTimeout(() => { rel(); process.exit(0) }, 600)`, pathToFileURL(path.join(D, 'seat-lock.mjs')).href, seatsLockPath(H)], { stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise((k) => holder.stdout.once('data', k))
  const t0 = Date.now()
  await rotateHub({ home: H, port: 1, dir: D, mode: 'disk' })
  assert.ok(Date.now() - t0 >= 400, '좌석 락이 풀릴 때까지 대기해야 함')
  assert.ok(fs.existsSync(path.join(H, 'owner.token')))
  fs.rmSync(H, { recursive: true, force: true })
})

test('P0-3: 기본 모드는 여전히 restart, 옵션 파싱 불변', () => {
  assert.equal(parseRotateArgs([]).mode, 'restart')
  assert.equal(parseRotateArgs(['--reload']).mode, 'reload')
  assert.equal(parseRotateArgs(['--no-restart']).mode, 'disk')
  assert.equal(parseRotateArgs(['--rekey-vault']).rekeyVault, true)
})

test('P0-3 지적(3): acquireLock의 실제 오류(ENOTDIR 등)는 "다른 rotate 진행 중"으로 치환되지 않고, 경합일 때만 경합 메시지', async () => {
  const H = tmpHome()
  const notDir = path.join(H, 'file')
  fs.writeFileSync(notDir, 'x')
  await assert.rejects(rotateHub({ home: path.join(notDir, 'sub'), port: 1, dir: D, mode: 'disk' }), (e) => {
    assert.doesNotMatch(e.message, /진행 중/)
    assert.ok(['ENOTDIR', 'EEXIST', 'EACCES'].includes(e.code), `실제 오류 코드 보존: ${e.code}`)
    return true
  })
  const rel = acquireLock(rotateLockPath(H), { timeoutMs: 0 })
  await assert.rejects(rotateHub({ home: H, port: 1, dir: D, mode: 'disk' }), /다른 hub rotate가 진행 중/)
  rel()
  fs.rmSync(H, { recursive: true, force: true })
})
