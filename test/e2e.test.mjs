// 실제 서버를 임시 폴더·다른 포트에 띄워 끊김·재시작·권한을 본다(가짜 ssh, 실제 세션에 보내지 않음)
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'; import net from 'node:net'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process'
// 고정 포트(48990)는 다른 테스트의 freePort() 범위와 병렬 실행 시 충돌했다 → 다른 테스트와 같은 패턴(포트 0 바인딩 후 반납)으로 받는다.
const freePort = () => new Promise((resolve, reject) => { const srv = net.createServer(); srv.unref(); srv.on('error', reject); srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)) }) })
const D = path.resolve(import.meta.dirname, '..'), H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenttalk-t-')), PORT = await freePort()
const bin = path.join(H, 'bin'); fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\necho "$*" >> ${H}/ssh.log\ncase "$*" in *-N*) exec sleep 60;; *hello*) echo '{"app":"agenttalk"}';; *python3*) echo '[{"sessionId":"r","name":"원격 - x","status":"idle","bridgeSessionId":"s1"}]';; *) cat >/dev/null;; esac\n`, { mode: 0o755 })
fs.writeFileSync(path.join(bin, 'python3'), `#!/bin/sh\ncat >/dev/null; echo '[{"sessionId":"a","name":"가 - x","status":"idle"},{"sessionId":"b","name":"나 - x","status":"idle"}]'\n`, { mode: 0o755 })
let c; const up = async () => { c = spawn('node', [path.join(D, 'server.mjs')], { env: { ...process.env, PATH: bin + ':' + process.env.PATH, AGENTTALK_HOME: H, AGENTTALK_NO_OFFICE: '1', AGENTTALK_NO_AUTOUPDATE: '1', AGENTTALK_LOCAL_PEERS: 'python', AGENTTALK_PORT: PORT }, stdio: 'ignore' }); for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${PORT}/api/hello`); return } catch { await new Promise((k) => setTimeout(k, 100)) } } }
const tok = () => fs.readFileSync(path.join(H, 'owner.token'), 'utf8')
const api = async (p, body, t = tok()) => { const r = await fetch(`http://127.0.0.1:${PORT}/api/${p}`, { method: body ? 'POST' : 'GET', headers: { 'x-agenttalk': t }, body: body && JSON.stringify(body) }); return { s: r.status, j: await r.json() } }
const nTun = () => fs.readFileSync(path.join(H, 'ssh.log'), 'utf8').split('\n').filter((l) => l.includes('-N')).length
const nap = (ms) => new Promise((k) => setTimeout(k, ms))
test('전체', { timeout: 90000 }, async () => {
  fs.writeFileSync(path.join(H, 'config.json'), JSON.stringify({ machines: [{ id: 'mac-one', label: '맥 one', ssh: 'mac-one' }] }))   // 사용자별 설정(배포판)
  fs.writeFileSync(path.join(H, 'owner.token'), ''); await up()
  assert.match(tok(), /^[0-9a-f]{48}$/); assert.equal((await api('rooms', null, '')).s, 403)
  const m = (await api('rooms', { kind: 'chat', who: [{ machine: 'local', key: 'a' }, { machine: 'mac-one', key: 'r' }] })).j
  let inv = m.invites; assert.equal(inv.length, 2)
  c.kill('SIGKILL'); await nap(300); await up() // ack 전에 죽음: 초대가 사라지지 않고 통로도 다시 열린다
  await nap(6500); assert.ok(nTun() >= 2)
  inv = []; for (let i = 0; i < 2 && !inv.length; i++) inv = (await api('desk')).j.invites; assert.equal(inv.length, 2)
  await api('desk', { got: inv })
  const code = inv.map((x) => x.message.match(/wait (\d+)\.(\w+)\.(\w+)/)); const T = code.map((x) => x[3])
  const pid = JSON.parse(fs.readFileSync(path.join(H, 'tunnels.json')))[0], n = nTun(); process.kill(pid); await nap(8000); assert.ok(nTun() > n, '통로 다시 열림')
  api(`rooms/${m.id}/wait`, null, T[1]); await nap(200)
  await api(`rooms/${m.id}/tell`, { text: '@가 확인' })
  const turn = (await api(`rooms/${m.id}/wait`, null, T[0])).j; assert.equal(turn.state, 'turn')
  const buf = Buffer.from(JSON.stringify({ text: '가나다', req: 'q1' })), cut = buf.indexOf(Buffer.from('나')) + 1
  const http = await import('node:http')
  const post = () => new Promise((ok) => { const r = http.request({ port: PORT, host: '127.0.0.1', method: 'POST', path: `/api/rooms/${m.id}/say`, headers: { 'x-agenttalk': T[0] } }, (s) => { s.resume(); ok(s.statusCode) }); r.write(buf.subarray(0, cut)); setTimeout(() => r.end(buf.subarray(cut)), 100) })
  assert.equal(await post(), 200); assert.equal(await post(), 200) // 같은 요청 두 번
  const v = (await api(`rooms/${m.id}`)).j; assert.deepEqual(v.messages.filter((x) => x.kind === 'talk').map((x) => x.text), ['가나다']); assert.ok(!JSON.stringify(v).includes(T[0]))
  assert.equal((await api(`rooms/${m.id}/rename`, { title: '새 이름' }, T[0])).s >= 400, true) // 참가자 열쇠로는 못 바꾼다
  await api(`rooms/${m.id}/rename`, { title: '새 이름' }); await api(`rooms/${m.id}/archive`, { on: true })
  let row = (await api('rooms')).j.rooms.find((x) => x.id === m.id); assert.equal(row.title, '새 이름'); assert.equal(row.archived, true)
  const w = api(`rooms/${m.id}/wait`, null, T[0]); await nap(200)
  await api(`rooms/${m.id}/delete`, {}); assert.equal((await w).j.state, 'done') // 기다리던 참가자는 돌려보낸다
  assert.ok(!(await api('rooms')).j.rooms.some((x) => x.id === m.id)); assert.ok(!fs.existsSync(path.join(H, 'rooms', m.id + '.json')))
  assert.equal((await api(`rooms/${m.id}/say`, { text: 'x' }, T[0])).s, 404)
  assert.ok((await api(`rooms/${m.id}/tell`, { text: 'x' }, T[0])).s >= 400)   // 참가자 열쇠로는 tell 못 한다(방이 지워진 뒤이므로 404)
})
test.after(async () => { c.kill(); await nap(300); fs.rmSync(H, { recursive: true, force: true }) })
