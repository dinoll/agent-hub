// P2 Package B 회귀 테스트: N3(청크 req·/aside dedup) · N4(휴지통 순서·롤백·충돌) · N6(ssh --) · N7(manifest) ·
// 데모#7(/wait 불필요 save 없음) · 데모#10(413·타임아웃) · 데모#17(비밀값 가드) · e2e 플레이크.
// 가짜 비밀값은 런타임에 조각을 이어 만든다(저장소에 키처럼 보이는 문자열을 남기지 않기 위해).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const D = path.resolve(import.meta.dirname, '..')
const nap = (ms) => new Promise((k) => setTimeout(k, ms))
const freePort = () => new Promise((resolve, reject) => { const srv = net.createServer(); srv.unref(); srv.on('error', reject); srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)) }) })

const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p2srv-'))
process.env.AGENTTALK_HOME = H   // tailscale.mjs/settings.mjs는 import 시점에 HOME을 읽는다(이 파일은 단독 프로세스)
const BIN = path.join(H, 'bin'); fs.mkdirSync(BIN)
fs.writeFileSync(path.join(BIN, 'ssh'), `#!/bin/sh\necho "$*" >> ${H}/ssh.log\ncase "$*" in *-N*) exec sleep 30;; *hello*) echo '{"app":"agenttalk"}';; *"echo ok"*) echo ok;; *scutil*) echo FakePC;; *) cat >/dev/null;; esac\n`, { mode: 0o755 })
process.env.PATH = BIN + ':' + process.env.PATH
fs.writeFileSync(path.join(H, 'config.json'), JSON.stringify({ machines: [{ id: 'mac-one', label: '맥 one', ssh: 'mac-one' }, { id: 'evil', label: 'evil', ssh: '-oProxyCommand=touch-pwned' }] }))
const sshLog = () => { try { return fs.readFileSync(path.join(H, 'ssh.log'), 'utf8') } catch { return '' } }

let PORT, srv
const own = () => fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim()
const call = async (method, p, body, tok = own()) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/${p}`, { method, headers: { 'x-agenttalk': tok, 'content-type': 'application/json' }, body: body !== undefined ? JSON.stringify(body) : undefined })
  return { s: r.status, j: await r.json().catch(() => ({})), h: r.headers }
}
before(async () => {
  PORT = await freePort()
  srv = spawn(process.execPath, [path.join(D, 'server.mjs')], { env: { ...process.env, AGENTTALK_PORT: String(PORT), AGENTTALK_LOCAL_PEERS: 'python', AGENTTALK_NO_AUTOUPDATE: '1', AGENTTALK_NO_OFFICE: '1', AGENTTALK_WAIT_MS: '500', AGENTTALK_HEADERS_TIMEOUT_MS: '1000', AGENTTALK_REQUEST_TIMEOUT_MS: '5000' }, stdio: 'ignore' })
  for (let i = 0; i < 100; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/api/hello`); if (r.ok) return } catch {} await nap(100) }
  throw new Error('server not ready')
})
after(() => { try { srv.kill() } catch {}; fs.rmSync(H, { recursive: true, force: true }) })

const newToolRoom = async (name) => {
  const c = await call('POST', 'rooms', { kind: 'chat', title: name, who: [{ machine: 'tool', name, harness: 'claude' }] })
  assert.equal(c.s, 200)
  return { id: c.j.id, tok: c.j.self[0].code.split('.')[2], pid: c.j.people[0].id }
}
const newPickleRoom = async (title) => {   // 차례를 받는 프로그램 참가자(피클). 다리가 살아 있어야 초대 목록에 뜬다
  await call('GET', 'pickle')
  const c = await call('POST', 'rooms', { kind: 'chat', title, who: [{ machine: 'pickle', key: 'pickle:피클 - 피클' }] })
  assert.equal(c.s, 200, JSON.stringify(c.j))
  const seat = (await call('GET', 'pickle')).j.seats.find((x) => x.room === c.j.id)
  return { id: c.j.id, tok: seat.code.split('.')[2], pid: seat.pid }
}
const roomFile = (id) => path.join(H, 'rooms', id + '.json')
const roomJson = (id) => JSON.parse(fs.readFileSync(roomFile(id), 'utf8'))
const sig = (f) => { const st = fs.statSync(f); return `${st.ino}:${st.mtimeMs}` }

// ───────────── N3 ─────────────
test('N3: postFormattedOutput는 청크마다 고정 req id를 주고 재시도해도 같은 id를 쓴다', async () => {
  const { postFormattedOutput } = await import('../tool-bridge.mjs')
  const calls = []; let failedOnce = false
  await postFormattedOutput({
    rawText: 'x', firstAct: 'say', roomId: 'r', onLog: () => {}, retryDelayMs: 1, chunkRetries: 2,
    formatFn: () => ({ text: 'c0', chunks: ['c0', 'c1', 'c2'] }),
    postFn: async (act, text, _extra, req) => { calls.push({ act, text, req }); if (text === 'c1' && !failedOnce) { failedOnce = true; throw new Error('network') } },
  })
  const c1 = calls.filter((c) => c.text === 'c1')
  assert.equal(c1.length, 2, '청크 1은 한 번 실패 후 재시도')
  assert.ok(c1[0].req && c1[0].req === c1[1].req, '재시도는 같은 req id')
  const reqs = ['c0', 'c1', 'c2'].map((t) => calls.find((c) => c.text === t).req)
  assert.equal(new Set(reqs).size, 3, '청크마다 서로 다른 req id')
  assert.ok(reqs.every(Boolean))
})

test('N3: 첫 청크도 실패하면 같은 req id로 재시도한다 — 영구 오류는 재시도 없이 던진다', async () => {
  const { postFormattedOutput } = await import('../tool-bridge.mjs')
  const run = (postFn) => postFormattedOutput({
    rawText: 'x', firstAct: 'say', roomId: 'r', onLog: () => {}, retryDelayMs: 1, chunkRetries: 2,
    formatFn: () => ({ text: 'c0', chunks: ['c0'] }), postFn,
  })
  // 일시 오류: 한 번 실패 후 성공 → 첫 청크 2회 호출, 같은 req
  let calls = []
  await run(async (act, text, _extra, req) => { calls.push({ act, text, req }); if (calls.length === 1) throw new Error('network') })
  assert.equal(calls.length, 2, '첫 청크는 한 번 실패 후 재시도')
  assert.equal(calls[0].req, calls[1].req, '재시도는 같은 req id')
  // 영구 오류(HTTP 400): 재시도 없이 1회만 시도하고 던진다
  calls = []
  await assert.rejects(() => run(async (_a, _t, _e, req) => { calls.push(req); throw new Error('HTTP 400 bad') }), /HTTP 400/)
  assert.equal(calls.length, 1, '영구 오류는 재시도하지 않는다')
  // 재시도를 다 써도 실패하면 던진다(침묵 유실 없음)
  calls = []
  await assert.rejects(() => run(async (_a, _t, _e, req) => { calls.push(req); throw new Error('network') }), /network/)
  assert.equal(calls.length, 3, '1회 + 재시도 2회')
})

test('N3: 다리가 받은 req를 서버 /aside에 그대로 전달해 dup으로 거른다(통합)', async () => {
  const { postFormattedOutput } = await import('../tool-bridge.mjs')
  const room = await newPickleRoom('n3-bridge')
  const postToServer = async (act, text, req) => {
    const r = await call('POST', `rooms/${room.id}/${act}`, { text, req }, room.tok)
    assert.equal(r.s, 200, JSON.stringify(r.j))
    return r.j
  }
  let failedOnce = false
  const seenReqs = []
  await postFormattedOutput({
    rawText: 'x', firstAct: 'aside', roomId: room.id, onLog: () => {}, retryDelayMs: 1, chunkRetries: 2,
    formatFn: () => ({ text: '다리1', chunks: ['다리1', '다리2'] }),
    // aside-bridge/tool-bridge의 postFn 자리: 받은 req를 서버에 그대로 전달한다
    postFn: async (act, text, _extra, req) => {
      seenReqs.push(req)
      if (text === '다리2' && !failedOnce) { failedOnce = true; throw new Error('network') }
      return postToServer(act, text, req)
    },
  })
  assert.equal(seenReqs.length, 3, '첫 청크 1회 + 둘째 청크 실패·재시도 2회')
  assert.equal(new Set(seenReqs).size, 2, '청크마다 고정 req, 재시도는 같은 req')
  assert.ok(seenReqs.every(Boolean))
  // 첫 청크의 req를 다시 보내면 서버가 dup으로 거른다 → 다리가 req를 실제로 전달했다는 라이브 증거
  const dup = await postToServer('aside', '다리1', seenReqs[0])
  assert.equal(dup.dup, true)
  const talk = (await call('GET', `rooms/${room.id}`)).j.messages.filter((m) => m.kind === 'talk').map((m) => m.text)
  assert.deepEqual(talk, ['다리1', '다리2'], '재시도·재전송에도 각 청크는 한 번만 오른다')
})

test('N3: /aside는 같은 req를 한 번만 올린다(req 없으면 기존처럼 모두 올림)', async () => {
  assert.equal((await call('GET', 'pickle')).s, 200)   // 피클 다리가 살아 있다고 알린다 → 초대 목록에 뜬다
  const c = await call('POST', 'rooms', { kind: 'chat', title: 'aside-dedup', who: [{ machine: 'pickle', key: '피클 - 피클'.replace(/^/, 'pickle:') }] })
  assert.equal(c.s, 200, JSON.stringify(c.j))
  const seat = (await call('GET', 'pickle')).j.seats.find((x) => x.room === c.j.id)
  const tok = seat.code.split('.')[2]
  const post = (b) => call('POST', `rooms/${c.j.id}/aside`, b, tok)
  assert.equal((await post({ text: '조각1', req: 'run:1' })).s, 200)
  const dup = await post({ text: '조각1', req: 'run:1' }); assert.equal(dup.s, 200); assert.equal(dup.j.dup, true)
  assert.equal((await post({ text: '조각2', req: 'run:2' })).s, 200)
  await post({ text: '무req' }); await post({ text: '무req' })
  const talk = (await call('GET', `rooms/${c.j.id}`)).j.messages.filter((m) => m.kind === 'talk').map((m) => m.text)
  assert.deepEqual(talk, ['조각1', '조각2', '무req', '무req'])
})

// ───────────── N4 ─────────────
const T = async () => await import('../trash.mjs')
const mkHome = (id = 'room1') => { const h = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p2trash-')); fs.mkdirSync(path.join(h, 'rooms'), { recursive: true }); fs.writeFileSync(path.join(h, 'rooms', id + '.json'), JSON.stringify({ id, title: 't', messages: [] })); return h }

test('N4: 같은 id가 이미 휴지통에 있으면 덮어쓰지 않고 409로 거부한다', async () => {
  const { moveRoomToTrash, trashedRoomPath, ensureTrashDirs } = await T(), h = mkHome()
  ensureTrashDirs(h); fs.writeFileSync(trashedRoomPath(h, 'room1'), '{"id":"room1","old":true}')
  await assert.rejects(async () => moveRoomToTrash(h, 'room1'), (e) => e.c === 409 && e.code === 'trash_id_conflict')
  assert.ok(fs.existsSync(path.join(h, 'rooms', 'room1.json')), '활성 방은 그대로')
  assert.equal(JSON.parse(fs.readFileSync(trashedRoomPath(h, 'room1'), 'utf8')).old, true, '휴지통의 옛 방은 그대로')
  fs.rmSync(h, { recursive: true, force: true })
})

test('N4: meta 쓰기가 실패하면 방은 옮겨지지 않는다', async () => {
  const { moveRoomToTrash, trashedMetaPath, trashedRoomPath, ensureTrashDirs } = await T(), h = mkHome()
  ensureTrashDirs(h); fs.mkdirSync(trashedMetaPath(h, 'room1') + '.tmp')   // tmp 자리에 디렉터리 → 쓰기 실패
  assert.throws(() => moveRoomToTrash(h, 'room1'))
  assert.ok(fs.existsSync(path.join(h, 'rooms', 'room1.json')), '방이 원위치')
  assert.ok(!fs.existsSync(trashedRoomPath(h, 'room1')), '휴지통에 meta 없는 방이 남지 않음')
  fs.rmSync(h, { recursive: true, force: true })
})

test('N4: meta 커밋(rename)이 실패하면 방을 원위치로 롤백하고 tmp도 지운다', async () => {
  const { moveRoomToTrash, trashedMetaPath, trashedRoomPath, ensureTrashDirs } = await T(), h = mkHome()
  ensureTrashDirs(h); let n = 0
  const renameFn = (a, b) => { if (++n === 2) throw Object.assign(new Error('EIO injected'), { code: 'EIO' }); fs.renameSync(a, b) }
  assert.throws(() => moveRoomToTrash(h, 'room1', { renameFn }), /EIO injected/)
  assert.ok(fs.existsSync(path.join(h, 'rooms', 'room1.json')), '롤백으로 방이 원위치')
  assert.ok(!fs.existsSync(trashedRoomPath(h, 'room1')))
  assert.ok(!fs.existsSync(trashedMetaPath(h, 'room1')) && !fs.existsSync(trashedMetaPath(h, 'room1') + '.tmp'))
  fs.rmSync(h, { recursive: true, force: true })
})

test('N4: 정상 이동은 방+meta가 짝으로 남고 tmp가 없다', async () => {
  const { moveRoomToTrash, trashedMetaPath, trashedRoomPath, listTrashedRooms } = await T(), h = mkHome()
  const r = moveRoomToTrash(h, 'room1')
  assert.ok(fs.existsSync(trashedRoomPath(h, 'room1')) && fs.existsSync(trashedMetaPath(h, 'room1')))
  assert.ok(!fs.existsSync(trashedMetaPath(h, 'room1') + '.tmp'))
  assert.equal(r.meta.id, 'room1'); assert.equal(listTrashedRooms(h)[0].metaValid, true)
  assert.equal(fs.statSync(trashedMetaPath(h, 'room1')).mode & 0o777, 0o600)
  fs.rmSync(h, { recursive: true, force: true })
})

test('N4: 서버 delete는 휴지통 충돌 시 409를 돌려주고 방을 유지한다', async () => {
  const room = await newToolRoom('Claude - trash-conflict')
  fs.mkdirSync(path.join(H, 'trash', 'rooms'), { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(H, 'trash', 'rooms', room.id + '.json'), JSON.stringify({ id: room.id, old: true }))
  const d = await call('POST', `rooms/${room.id}/delete`, {})
  assert.equal(d.s, 409); assert.ok(fs.existsSync(roomFile(room.id)))
  assert.equal((await call('GET', `rooms/${room.id}`)).s, 200, '방은 계속 열려 있다')
})

test('N4: 고아 meta tmp는 list/purge가 치우고, 유예 안의 진행 중 tmp는 남긴다', async () => {
  const { listTrashedRooms, purgeExpiredTrash, ensureTrashDirs, trashedMetaPath, moveRoomToTrash } = await T(), h = mkHome()
  ensureTrashDirs(h)
  const oldTmp = trashedMetaPath(h, 'room1') + '.tmp', freshTmp = trashedMetaPath(h, 'room2') + '.tmp'
  fs.writeFileSync(oldTmp, '{}'); fs.writeFileSync(freshTmp, '{}')
  fs.utimesSync(oldTmp, new Date(Date.now() - 10 * 60e3), new Date(Date.now() - 10 * 60e3))   // 유예(5분)를 넘긴 고아
  const listed = listTrashedRooms(h)
  assert.ok(!fs.existsSync(oldTmp), 'list가 오래된 고아 tmp를 치운다')
  assert.ok(fs.existsSync(freshTmp), '진행 중일 수 있는 새 tmp는 남긴다')
  assert.ok(!listed.some((e) => e.id === 'room1' || e.id === 'room2'), 'tmp만으로는 방 목록에 안 뜬다')
  const purged = purgeExpiredTrash(h)
  assert.ok(fs.existsSync(freshTmp), 'purge도 새 tmp는 남긴다')
  assert.ok(!purged.skipped.some((s) => s.id === 'room1' || s.id === 'room2'))
  // 정상 이동 후에는 tmp가 남지 않고, 이동한 방은 list에 보인다
  moveRoomToTrash(h, 'room1')
  assert.equal(listTrashedRooms(h).length, 1)
  assert.equal(listTrashedRooms(h)[0].id, 'room1')
  fs.rmSync(h, { recursive: true, force: true })
})

// ───────────── N6 / 데모#11 ─────────────
test('N6: 서버의 모든 ssh 호출은 호스트 앞에 -- 를 두고, 앞 - 호스트는 설정에서 걸러진다', async () => {
  await call('GET', 'peers?v=2')   // 원격 PC 조회도 한 번 일으킨다
  const lines = sshLog().split('\n').filter(Boolean)
  const mine = lines.filter((l) => l.includes('mac-one'))
  assert.ok(mine.length >= 1, 'mac-one ssh 호출이 기록됨')
  for (const l of mine) assert.match(l, / -- mac-one\b/, l)
  assert.ok(!lines.some((l) => l.includes('ProxyCommand')), '앞 - 호스트는 ssh에 닿지 않는다')
})

test('N6: tailscale addPeer는 앞 - 를 거부하고, ssh에 -- 를 앞세운다', async () => {
  const { addPeer, SSH_HOST_RE } = await import('../tailscale.mjs')
  for (const bad of ['-oProxyCommand=x', '-host', '--', '-', '', 'a b', 'a;b', '.hidden']) { if (bad === '.hidden') assert.ok(!SSH_HOST_RE.test(bad)); else await assert.rejects(() => addPeer(bad, 'x'), /올바르지 않/) }
  const before = sshLog().split('\n').length
  const m = await addPeer('peer-1.tail.ts.net', 'peer')
  assert.equal(m.ssh, 'peer-1.tail.ts.net')
  const added = sshLog().split('\n').slice(before - 1).filter((l) => l.includes('peer-1'))
  assert.ok(added.length >= 1); for (const l of added) assert.match(l, / -- peer-1\.tail\.ts\.net /, l)
  assert.ok(!sshLog().includes('-oProxyCommand'))
})

// ───────────── N7 ─────────────
test('N7: manifest — 열쇠가 맞을 때만 start_url에 ?k=, 응답은 no-store·no-referrer·noindex', async () => {
  const good = await fetch(`http://127.0.0.1:${PORT}/manifest.webmanifest?k=${own()}`), gj = await good.json()
  assert.equal(gj.start_url, `/?k=${own()}`)
  assert.equal(good.headers.get('cache-control'), 'no-store'); assert.equal(good.headers.get('referrer-policy'), 'no-referrer'); assert.match(good.headers.get('x-robots-tag') || '', /noindex/)
  for (const q of ['', '?k=', '?k=' + '0'.repeat(48), '?k=bad']) {
    const r = await fetch(`http://127.0.0.1:${PORT}/manifest.webmanifest${q}`), j = await r.json()
    assert.equal(j.start_url, '/', q); assert.ok(!JSON.stringify(j).includes(own()))
  }
})

// ───────────── 데모#7 ─────────────
test('데모#7: /wait는 상태 변화가 없으면 방 파일을 쓰지 않고, 변화(입장·종료 확인)는 저장한다', async () => {
  const room = await newPickleRoom('waitsave')
  assert.equal(roomJson(room.id).people[0].state, 'invited')
  await call('GET', `rooms/${room.id}/wait`, undefined, room.tok)   // 입장: 상태 변화 → 저장돼야 한다
  assert.equal(roomJson(room.id).people[0].state, 'joined', '입장은 디스크에 반영')
  await nap(2500)   // chatTick(2초) 간섭 배제
  const s0 = sig(roomFile(room.id))
  for (let i = 0; i < 3; i++) { const w = await call('GET', `rooms/${room.id}/wait`, undefined, room.tok); assert.equal(w.j.state, 'wait') }
  assert.equal(sig(roomFile(room.id)), s0, '변화 없는 /wait 진입·타임아웃·종료는 방 파일을 다시 쓰지 않는다')
  // 변화가 있는 경우(방 종료 → 첫 done 수령으로 parked)는 여전히 저장된다
  await call('POST', `rooms/${room.id}/end`, {})
  const d = await call('GET', `rooms/${room.id}/wait`, undefined, room.tok); assert.equal(d.j.state, 'done')
  assert.equal(roomJson(room.id).people[0].parked, true, 'done 확인(parked)은 디스크에 반영')
})

// ───────────── 데모#10 ─────────────
const rawRequest = (head, onOpen) => new Promise((resolve) => { const s = net.connect(PORT, '127.0.0.1'); let buf = ''; const t0 = Date.now(); s.on('data', (d) => { buf += d }); s.on('error', () => {}); s.on('close', () => resolve({ buf, ms: Date.now() - t0, s })); s.write(head); onOpen?.(s) })

test('데모#10: Content-Length가 한도를 넘으면 본문을 기다리지 않고 413 후 연결을 끊는다', async () => {
  const room = await newToolRoom('Claude - toolong')
  const head = `POST /api/rooms/${room.id}/post HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nx-agenttalk: ${room.tok}\r\ncontent-type: application/json\r\ncontent-length: 104857600\r\n\r\n{"text":"`
  const r = await Promise.race([rawRequest(head), nap(4000).then(() => ({ buf: '', ms: 4000, timeout: true }))])
  assert.ok(!r.timeout, '4초 안에 응답·종료가 와야 한다')
  assert.match(r.buf, /^HTTP\/1\.1 413/); assert.match(r.buf, /connection: close/i)
})

test('데모#10: 본문이 한도를 넘게 흘러오면 413 후 소켓을 끊어 업로드를 멈춘다', async () => {
  const room = await newToolRoom('Claude - streamcut')
  const head = `POST /api/rooms/${room.id}/post HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nx-agenttalk: ${room.tok}\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n`
  let sent = 0, timer
  const done = rawRequest(head, (s) => { timer = setInterval(() => { if (s.destroyed) return clearInterval(timer); const part = 'a'.repeat(65536); sent += part.length; s.write(`${part.length.toString(16)}\r\n${part}\r\n`) }, 5) })
  const r = await Promise.race([done, nap(6000).then(() => ({ buf: '', timeout: true }))]); clearInterval(timer)
  assert.ok(!r.timeout, '서버가 소켓을 끊어야 한다')
  assert.match(r.buf, /^HTTP\/1\.1 413/); assert.ok(sent < 5e6, `업로드가 계속됨(${sent}B)`)
})

test('데모#10: 헤더를 다 보내지 않고 멈춘 연결은 headersTimeout 안에 끊긴다', async () => {
  const r = await Promise.race([rawRequest(`POST /api/rooms HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\n`), nap(8000).then(() => ({ timeout: true }))])
  assert.ok(!r.timeout, 'headersTimeout(테스트에서 1초)이 적용돼 연결이 끊겨야 한다'); assert.ok(r.ms < 6000, `끊기는 데 ${r.ms}ms`)
})

test('데모#10: 한도 안의 본문은 정상 처리된다(회귀)', async () => {
  const room = await newToolRoom('Claude - okbody')
  const r = await call('POST', `rooms/${room.id}/post`, { text: 'ok', pad: 'a'.repeat(150000) }, room.tok)
  assert.equal(r.s, 200)
})

// ───────────── 데모#17 ─────────────
const FAKE = {   // 조각을 이어 붙여 만든 가짜 값
  slack: 'xo' + 'xb-' + '1234567890-abcdefghij',
  github: 'gh' + 'p_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8',
  githubPat: 'github' + '_pat_' + '11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz',
  openai: 'sk' + '-proj-' + 'Ab12Cd34Ef56Gh78Ij90Kl12Mn34Op56',
  aws: 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP',
  pem: '-----BEGIN ' + 'RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu\n-----END ' + 'RSA PRIVATE KEY-----',
}
const SAFE = [
  `48610.abcdef0123456789.${'0123456789abcdef'.repeat(3)}`,   // 좌석 코드
  'a'.repeat(0) + '0123456789abcdef'.repeat(3),               // 48자 hex 열쇠 형태
  'sk-learn-is-a-very-long-kebab-case-identifier-name',          // sk- 로 시작해도 숫자 없는 긴 단어
  'risk-assessment-framework-document-version-two',
  'ghost_town_is_not_a_token and xoxo hugs', 'AKIA 라는 접두사 설명', 'sha256:' + 'ab12'.repeat(16), '-----BEGIN PUBLIC KEY----- 는 공개 키',
]

test('데모#17: post는 비밀값을 가려서 올리고 정상 값(좌석 코드 등)은 그대로 둔다', async () => {
  const room = await newToolRoom('Claude - dlp-post')
  for (const [k, v] of Object.entries(FAKE)) {
    const r = await call('POST', `rooms/${room.id}/post`, { text: `값: ${v} 끝` }, room.tok)
    assert.equal(r.s, 200, k); assert.ok(Array.isArray(r.j.redacted) && r.j.redacted.length, `${k} 가림 표시`)
  }
  const texts = (await call('GET', `rooms/${room.id}`)).j.messages.filter((m) => m.kind === 'talk').map((m) => m.text).join('\n')
  for (const [k, v] of Object.entries(FAKE)) assert.ok(!texts.includes(v.slice(0, 30)), `${k} 원문이 방에 남음`)
  assert.ok(!texts.includes('MIIBOgIBAAJ'), 'PEM 본문도 가려짐'); assert.match(texts, /\[비밀값 가림:/)
  assert.ok(!fs.readFileSync(roomFile(room.id), 'utf8').includes(FAKE.slack), '방 파일에도 없음')
  for (const v of SAFE) { const r = await call('POST', `rooms/${room.id}/post`, { text: v }, room.tok); assert.equal(r.s, 200, v); assert.equal(r.j.redacted, undefined, `오탐: ${v}`) }
  const after = (await call('GET', `rooms/${room.id}`)).j.messages.filter((m) => m.kind === 'talk').map((m) => m.text)
  for (const v of SAFE) assert.ok(after.includes(v), `정상 값이 변형됨: ${v}`)
})

test('데모#17: aside·say·tell 경로도 같은 가드를 쓴다(tell은 거부)', async () => {
  // aside
  const c = { j: await newPickleRoom('dlp-aside') }, ptok = c.j.tok
  const a = await call('POST', `rooms/${c.j.id}/aside`, { text: FAKE.github }, ptok); assert.equal(a.s, 200); assert.deepEqual(a.j.redacted, ['github'])
  assert.ok(!(await call('GET', `rooms/${c.j.id}`)).j.messages.some((m) => (m.text || '').includes(FAKE.github.slice(0, 20))))
  // tell(방 주인): 거부, 정상 값은 통과
  const room = await newPickleRoom('dlp-say')
  const t = await call('POST', `rooms/${room.id}/tell`, { text: `@피클 이거 써 ${FAKE.aws}` }); assert.equal(t.s, 400); assert.equal(t.j.code, 'secret_detected'); assert.ok(!JSON.stringify(t.j).includes(FAKE.aws))
  assert.equal((await call('POST', `rooms/${room.id}/tell`, { text: `@피클 코드 ${SAFE[0]} 확인` })).s, 200)
  // say
  let turn = null; for (let i = 0; i < 6 && turn?.state !== 'turn'; i++) turn = (await call('GET', `rooms/${room.id}/wait`, undefined, room.tok)).j
  assert.equal(turn.state, 'turn')
  const s = await call('POST', `rooms/${room.id}/say`, { text: `키는 ${FAKE.slack}`, req: 'dlp-1' }, room.tok); assert.equal(s.s, 200); assert.deepEqual(s.j.redacted, ['slack'])
  assert.ok(!fs.readFileSync(roomFile(room.id), 'utf8').includes(FAKE.slack))
})

// ───────────── e2e 플레이크 ─────────────
test('e2e: 고정 포트(48990)와 if (false) 죽은 assertion이 없다', () => {
  const src = fs.readFileSync(path.join(D, 'test', 'e2e.test.mjs'), 'utf8')
  assert.ok(!/PORT\s*=\s*48990/.test(src), '고정 포트 사용')
  assert.ok(/PORT = await freePort\(\)/.test(src), 'freePort 사용')
  assert.ok(!/if \(false\)/.test(src), '죽은 assertion')
})

// ───────────── 비평 #9 수정 가드(문서·주석·단발 경로 — 라이브 경로가 없어 내용 고정으로 회귀 방지) ─────────────
test('비평#9-3: workflow.md 4명 산식은 V를 포함한 4×2+2+2=12(초과)이다', () => {
  const src = fs.readFileSync(path.join(D, 'workflow.md'), 'utf8')
  assert.ok(!/4×2 \+ 2 = 10/.test(src), 'V를 누락한 옛 산식')
  assert.match(src, /4×2\+2\+2=12/)
})

test('비평#9-5: server.mjs waitAt 주석은 방 파일 기록 가능성을 정확히 적는다', () => {
  const src = fs.readFileSync(path.join(D, 'server.mjs'), 'utf8')
  assert.ok(!src.includes('메모리에만 쓰는 값'), '틀린 옛 주석')
  assert.match(src, /waitSig 비교에서만 제외/)
  assert.match(src, /serializeRoom이 사람 필드를 그대로 펼쳐 방 파일에도 함께 기록/)
})

test('비평#9-4: aside-bridge 늦은 답 실패 알림에도 req를 단다', () => {
  const src = fs.readFileSync(path.join(D, 'aside-bridge.mjs'), 'utf8')
  const errPath = src.split('\n').filter((l) => l.includes('/aside') && l.includes('f.text'))
  assert.equal(errPath.length, 1, '늦은 답 실패 알림 경로 1곳')
  assert.match(errPath[0], /req: crypto\.randomUUID\(\)/)
})
