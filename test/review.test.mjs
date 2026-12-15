// 재검수 지적(한 번에 10통, 재시작 때 원격이 안 닿음)
import test from 'node:test'; import assert from 'node:assert/strict'
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process'
const D = path.resolve(import.meta.dirname, '..'), H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenttalk-r-')), PORT = 48994, bin = path.join(H, 'bin'); fs.mkdirSync(bin)
fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\ncat >/dev/null\nexit 255\n', { mode: 0o755 })
const P = Array.from({ length: 6 }, (_, i) => ({ sessionId: 's' + i, name: `이름${i} - x`, status: 'idle' })); fs.writeFileSync(path.join(bin, 'python3'), `#!/bin/sh\ncat >/dev/null; echo '${JSON.stringify(P)}'\n`, { mode: 0o755 })
let c; const nap = (ms) => new Promise((k) => setTimeout(k, ms))
test('한 번에 10통, 재시작 때 건넨 사람 유지', { timeout: 60000 }, async () => {
  fs.mkdirSync(path.join(H, 'rooms'))
  const pr = (o) => ({ id: 'p' + Math.random(), token: 't', sessionId: 'x', bridge: null, seen: 0, given: 0, strikes: 0, error: null, ...o })
  fs.writeFileSync(path.join(H, 'rooms', 'abcd.json'), JSON.stringify({ id: 'abcd', kind: 'chat', topic: 'x', status: 'talking', createdAt: Date.now(), handedAt: Date.now(), ready: true, queue: [], calls: [], messages: [], turn: null, people: [pr({ name: 'a', machine: 'local', state: 'joined' }), pr({ name: 'b', machine: 'mac-one', state: 'invited', handed: true })] }))
  c = spawn('node', [path.join(D, 'server.mjs')], { env: { ...process.env, PATH: bin + ':' + process.env.PATH, AGENTTALK_HOME: H, AGENTTALK_NO_OFFICE: '1', AGENTTALK_NO_AUTOUPDATE: '1', AGENTTALK_LOCAL_PEERS: 'python', AGENTTALK_PORT: PORT }, stdio: 'ignore' })
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${PORT}/api/hello`); break } catch { await nap(100) } }
  const t = fs.readFileSync(path.join(H, 'owner.token'), 'utf8'), api = async (p, b) => (await fetch(`http://127.0.0.1:${PORT}/api/${p}`, { method: b ? 'POST' : 'GET', headers: { 'x-agenttalk': t }, body: b && JSON.stringify(b) })).json()
  await nap(4000); assert.equal((await api('rooms/abcd')).status, 'talking')
  // Verify non-chat room creation is rejected
  assert.match((await api('rooms', { topic: 't', goal: 'g', who: [{ machine: 'local', name: P[0].name, mod: true }] })).error, /대화방/)
  for (let i = 0; i < 2; i++) {
    const r = await api('rooms', { kind: 'chat', who: P.map((x) => ({ machine: 'local', key: x.sessionId })) })
    assert.equal(r.invites.length, 6)
  }
  await nap(500)
  // After lease expires or with fresh chat rooms via desk: verify handed flag persisted on abcd
  assert.equal((await api('rooms/abcd')).people[1].handed, true)
})
test.after(async () => { c.kill(); await nap(300); fs.rmSync(H, { recursive: true, force: true }) })
test('맥 one 연결을 기다리는 방을 지우면 되살아나지 않는다', { timeout: 60000 }, async () => {
  const H2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agenttalk-d-')), b2 = path.join(H2, 'bin'); fs.mkdirSync(b2)
  fs.writeFileSync(path.join(b2, 'ssh'), `#!/bin/sh\ncase "$*" in *-N*) exec sleep 60;; *python3*) echo '[{"sessionId":"r","name":"원격 - x","status":"idle","bridgeSessionId":"s1"}]';; *) sleep 4; cat >/dev/null;; esac\n`, { mode: 0o755 })
  fs.writeFileSync(path.join(b2, 'python3'), `#!/bin/sh\ncat >/dev/null; echo '[{"sessionId":"a","name":"가 - x","status":"idle"}]'\n`, { mode: 0o755 })
  fs.writeFileSync(path.join(H2, 'config.json'), JSON.stringify({ machines: [{ id: 'mac-one', label: '맥 one', ssh: 'mac-one' }] }))
  const run = () => spawn('node', [path.join(D, 'server.mjs')], { env: { ...process.env, PATH: b2 + ':' + process.env.PATH, AGENTTALK_HOME: H2, AGENTTALK_NO_OFFICE: '1', AGENTTALK_NO_AUTOUPDATE: '1', AGENTTALK_LOCAL_PEERS: 'python', AGENTTALK_PORT: 48996 }, stdio: 'ignore' })
  const ready = async () => { for (let i = 0; i < 50; i++) { try { await fetch('http://127.0.0.1:48996/api/hello'); return } catch { await nap(100) } } }
  let s2 = run(); await ready()
  const t = fs.readFileSync(path.join(H2, 'owner.token'), 'utf8'), api = async (p, b) => (await fetch(`http://127.0.0.1:48996/api/${p}`, { method: b ? 'POST' : 'GET', headers: { 'x-agenttalk': t }, body: b && JSON.stringify(b) })).json()
  // Start chat room creation against slow SSH (do not await before deleting)
  const createP = api('rooms', { kind: 'chat', who: [{ machine: 'local', key: 'a' }, { machine: 'mac-one', key: 'r' }] })
  let rid = null
  for (let i = 0; i < 40 && !rid; i++) { await nap(100); rid = (await api('rooms')).rooms[0]?.id }
  assert.ok(rid, 'room created before SSH link finished')
  await api(`rooms/${rid}/delete`, {}); await createP.catch(() => {}); await nap(5000)
  assert.ok(!fs.existsSync(path.join(H2, 'rooms', rid + '.json')))
  s2.kill(); await nap(300); s2 = run(); await ready(); assert.ok(!(await api('rooms')).rooms.some((x) => x.id === rid))
  s2.kill(); await nap(300); fs.rmSync(H2, { recursive: true, force: true })
})
