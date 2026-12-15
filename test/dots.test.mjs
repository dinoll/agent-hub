// 닷츠 다리: 가짜 슬랙 서버로 방 글 → DM → 닷 답 → 방 왕복을 본다(실제 슬랙·닷츠에 보내지 않음, 자동 실행 등록 없음)
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http'; import { spawn } from 'node:child_process'
const D = path.resolve(import.meta.dirname, '..'), H = fs.mkdtempSync(path.join(os.tmpdir(), 'aigit-dots-')), PORT = 48961, SP = 48962
const sleep = (ms) => new Promise((k) => setTimeout(k, ms))
test('닷츠 다리 왕복', { timeout: 60000 }, async () => {
  const msgs = [], posted = []; let n = 1
  const slack = http.createServer(async (q, s) => {
    let b = ''; for await (const d of q) b += d; const a = b ? JSON.parse(b) : {}, m = q.url.slice(1)
    assert.equal(q.headers.authorization, 'Bearer xoxp-test')
    const ok = (j) => { s.setHeader('content-type', 'application/json'); s.end(JSON.stringify({ ok: true, ...j })) }
    if (m === 'auth.test') return ok({ user_id: 'UME' })
    if (m === 'conversations.list') return ok({ channels: [{ id: 'DDOT00001', user: 'UBOT' }, { id: 'DPERSON01', user: 'UPAL' }] })
    if (m === 'users.info') return ok({ user: a.user === 'UBOT' ? { is_bot: true, real_name: 'My Dot' } : { is_bot: false, real_name: 'Pal' } })
    if (m === 'chat.postMessage') { const ts = `${1000 + n++}.000100`; msgs.push({ ts, user: 'UME', text: a.text }); posted.push(a); setTimeout(() => msgs.push({ ts: `${1000 + n++}.000200`, user: 'UBOT', bot_id: 'B1', text: '닷 답: 확인했어요' }), 800); return ok({ ts }) }
    if (m === 'conversations.history') return ok({ messages: msgs.filter((x) => Number(x.ts) >= Number(a.oldest)).reverse() })
    if (m === 'conversations.replies') return ok({ messages: [] })
    s.end(JSON.stringify({ ok: false, error: 'unknown_method' }))
  }).listen(SP)
  fs.writeFileSync(path.join(H, 'dots.json'), JSON.stringify({ token: 'xoxp-test', channel: 'DDOT00001', name: 'My Dot' }))
  const env = { ...process.env, AGENTTALK_HOME: H, AGENTTALK_PORT: String(PORT), AGENTTALK_NO_OFFICE: '1', AGENTTALK_NO_AUTOUPDATE: '1', AGENTTALK_LOCAL_PEERS: 'python', SLACK_API: `http://127.0.0.1:${SP}`, DOTS_POLL_MS: '300', DOTS_QUIET_MS: '1200' }
  const srv = spawn(process.execPath, [path.join(D, 'server.mjs')], { env, stdio: 'ignore' })
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${PORT}/api/hello`); break } catch { await sleep(100) } }
    const tok = fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim()
    const call = async (p, body) => (await fetch(`http://127.0.0.1:${PORT}/api/${p}`, { method: body ? 'POST' : 'GET', headers: { 'x-agenttalk': tok }, body: body && JSON.stringify(body) })).json()
    const dm = await call('setup/dots/token', { token: 'xoxp-test' })   // 설정 1단계: 앱 DM만 골라 보여 준다
    assert.deepEqual(dm.dms, [{ channel: 'DDOT00001', name: 'My Dot' }])
    const peers = (await call('peers?v=2')).machines.flatMap((m) => m.sessions).filter((x) => x.machine === 'dots')
    assert.equal(peers.length, 1); assert.equal(peers[0].name, 'Dots - My Dot')
    const r = await call('rooms', { kind: 'chat', who: [{ machine: 'dots', key: peers[0].key }] })
    const br = spawn(process.execPath, [path.join(D, 'dots-bridge.mjs'), 'run'], { env, stdio: 'ignore' })
    try {
      await call(`rooms/${r.id}/tell`, { text: '연결 시험이야' })
      let got
      for (let i = 0; i < 60 && !got; i++) { await sleep(300); got = (await call(`rooms/${r.id}`)).messages.find((m) => m.kind === 'talk' && /닷 답/.test(m.text)) }
      assert.ok(got, '닷 답이 방에 올라와야 함'); assert.equal(got.text, '닷 답: 확인했어요')
      assert.match(posted[0].text, /^\[에이지트 대화방에서 온 글\]/); assert.match(posted[0].text, /연결 시험이야/); assert.equal(posted[0].channel, 'DDOT00001')
      assert.ok(!fs.readFileSync(path.join(H, 'dots-bridge.log'), 'utf8').includes('xoxp-test'), '토큰이 기록에 남으면 안 됨')
    } finally { br.kill() }
  } finally { srv.kill(); slack.close() }
})
