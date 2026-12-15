#!/usr/bin/env node
// 에이지트(AIGIT) 명령(12-01 배포판: 파이썬 없이 Node만으로). 옛 파이썬 명령 agenttalk와 같은 하위 명령을 그대로 받는다.
// 참가자: aigit wait <초대코드> | say <초대코드>(글은 표준 입력) | pass | leave  (--once: 올리고 바로 끝)
// 플러그인: aigit rooms | new <에이전트,…> [첫 글] | post <방> <글> | read <방> [번호] [초] | join <방> | out <방> | mcp
// 방 주인: aigit open | peers | show <방> | tell <방> <글> | end <방> | delete <방> | trash | restore <방> | purge | desk | keys | rotate | workflow
// 설치: aigit setup | connect <muse|aside|pickle> | status | uninstall  (setup.mjs)
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DIR, HOME } from './settings.mjs'
import { ensureApp } from './app.mjs'

const PORT = Number(process.env.AGENTTALK_PORT || 48610)
const sleep = (ms) => new Promise((k) => setTimeout(k, ms))
const die = (m) => { console.error(m); process.exit(1) }
const HELP = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 6).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')

async function req(method, p, body, { port = PORT, token = '', ms = 40000 } = {}) {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'content-type': 'application/json', 'x-agenttalk': token }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(ms) })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) die(`에이지트 오류: ${j.error || r.status}`)
  return j
}
async function send(port, room, token, act, body) {
  body.req = crypto.randomUUID()   // 응답이 사라져도 같은 번호로 다시 보내 두 번 올라가지 않는다
  for (let i = 0; i < 60; i++) { try { return await req('POST', `/api/rooms/${room}/${act}`, body, { port, token }) } catch { await sleep(Math.min(5, 1 + i) * 1000) } }
  die('에이지트: 대화방 서버와 연결이 끊겨 글이 올라가지 않았습니다.')
}
async function wait(port, room, token) {
  for (let fails = 0; ;) {
    let j
    try { j = await req('GET', `/api/rooms/${room}/wait`, undefined, { port, token, ms: 120000 }); fails = 0 } catch { if (++fails > 120) die('에이지트: 대화방 서버와 연결이 끊겼습니다. 회의에서 빠진 것으로 보고 하던 일로 돌아가세요.'); await sleep(5000); continue }
    if (j.state !== 'wait') { console.log(j.text); return }
  }
}
export async function up() {   // 서버가 꺼져 있으면 띄운다. 우리 서버인지 이름까지 확인한 뒤에만 열쇠를 보낸다
  const hello = async () => { try { const r = await fetch(`http://127.0.0.1:${PORT}/api/hello`, { signal: AbortSignal.timeout(2000) }); const j = await r.json(); return j.app === 'agenttalk' ? j : null } catch { return null } }
  const alive = async () => !!(await hello())
  if (await alive()) return
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 })
  const out = fs.openSync(path.join(HOME, 'server.log'), 'a')
  spawn(process.execPath, [path.join(DIR, 'server.mjs')], { detached: true, stdio: ['ignore', out, out], windowsHide: true }).unref()
  for (let i = 0; i < 80; i++) { if (await alive()) return; await sleep(100) }
  die(`대화방 서버가 뜨지 않았습니다: ${path.join(HOME, 'server.log')}`)
}
const ownerTok = () => fs.readFileSync(path.join(HOME, 'owner.token'), 'utf8').trim()
async function owner(method, p, body) { await up(); return req(method, p, body, { token: ownerTok(), ms: 90000 }) }
const readStdin = () => new Promise((ok) => { let s = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (d) => (s += d)); process.stdin.on('end', () => ok(s)) })
function openUrl(u) { const [c, a] = process.platform === 'darwin' ? ['open', [u]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', u]] : ['xdg-open', [u]]; spawnSync(c, a, { stdio: 'ignore' }) }

async function showInvites(l) {
  await owner('POST', '/api/desk', { got: l.map((x) => ({ room: x.room, pid: x.pid })) })
  console.log('아래 초대를 한 통씩, message를 글자 그대로 보내세요. 받는 세션이 자기 자신이면 보내지 말고 안내대로 직접 들어오세요.')
  console.log('- 「앱」 줄: mcp__ccd_session_mgmt__send_message(session_id=to, message) — 쉬는 세션도 깨우고 권한 모드가 달라도 보류되지 않습니다.')
  console.log('- 「원격」·「이름」 줄: SendMessage(to, message).')
  for (const x of l) console.log(`\n===== ${{ app: '앱', bridge: '원격' }[x.via] || '이름'} to: ${x.to}  (${x.name})\n${x.message}\n=====`)
}

async function main(a) {
  const app = ensureApp()   // 플러그인 캐시에서 불렸으면 고정 자리(~/.agenttalk/app)로 맞추고 그쪽 명령으로 넘긴다
  if (app.dir !== DIR) { const r = spawnSync(process.execPath, [path.join(app.dir, 'aigit.mjs'), ...a], { stdio: 'inherit' }); process.exit(r.status ?? 1) }
  const c = a[0]
  if (!c || c === '-h' || c === '--help') return console.log(HELP)
  if (['wait', 'say', 'pass', 'leave'].includes(c)) {
    if (!a[1] || a[1].split('.').length !== 3) die('초대코드가 필요합니다')
    const [ps, room, token] = a[1].split('.'), port = Number(ps)
    const once = a.includes('--once'); a = a.filter((x) => x !== '--once')
    if (c === 'say') { const text = a.slice(2).join(' ') || await readStdin(); if (!text.trim()) die('글이 비었습니다'); await send(port, room, token, 'say', { text }) }
    else if (c !== 'wait') await send(port, room, token, c, {})
    if (c !== 'leave' && !once) await wait(port, room, token)
    else if (once) console.log('올렸습니다.')
    return
  }
  if (['rooms', 'new', 'post', 'read', 'join', 'out', 'mcp'].includes(c)) {   // 플러그인 명령: 같은 일을 하는 MCP 서버(mcp.mjs)를 그대로 부른다
    const mj = path.join(DIR, 'mcp.mjs')
    if (c === 'mcp') { const p = spawn(process.execPath, [mj], { stdio: 'inherit' }); p.on('exit', (code) => process.exit(code ?? 0)); return }
    let tool, args
    if (c === 'rooms') [tool, args] = ['aigit_rooms', {}]
    else if (c === 'new') { if (!a[1]) die('aigit new <에이전트,에이전트> [첫 글]'); [tool, args] = ['aigit_open', { agents: a[1].split(',').map((x) => x.trim()).filter(Boolean), ...(a.length > 2 ? { message: a.slice(2).join(' ') } : {}) }] }
    else if (c === 'post') { if (a.length < 3) die('aigit post <방> <글>'); [tool, args] = ['aigit_say', { room: a[1], text: a.slice(2).join(' ') }] }
    else if (c === 'read') { if (!a[1]) die('aigit read <방> [글 번호 뒤] [기다릴 초]'); [tool, args] = ['aigit_read', { room: a[1], ...(a[2] ? { after: Number(a[2]) } : {}), ...(a[3] ? { wait_seconds: Number(a[3]) } : {}) }] }
    else if (c === 'join') [tool, args] = ['aigit_join', { room: a[1] }]
    else [tool, args] = ['aigit_leave', { room: a[1] }]
    const r = spawnSync(process.execPath, [mj, 'call', tool, JSON.stringify(args)], { stdio: 'inherit', env: { ...process.env, AIGIT_CLIENT: process.env.AIGIT_CLIENT || 'terminal' } })
    process.exit(r.status ?? 1)
  }
  if (['setup', 'connect', 'disconnect', 'status', 'uninstall'].includes(c)) { const { run } = await import('./setup.mjs'); return run(a) }
  if (c === 'keys') {
    const { inspectKeyStatus } = await import('./keys.mjs')
    const st = inspectKeyStatus(HOME)
    for (const [k, v] of Object.entries(st.keys)) {
      console.log(`${k.padEnd(10)} status=${v.expired ? 'EXPIRED' : 'valid  '} len=${v.length} fp=${v.fingerprint || '-'} expires=${v.expiresAt || '-'} daysLeft=${v.daysLeft ?? '-'}`)
    }
    console.log(`vault      status=${st.vault.present ? 'present' : 'missing'} bytes=${st.vault.bytes} fp=${st.vault.fingerprint || '-'}`)
    return
  }
  if (c === 'rotate') {
    const { parseRotateArgs, rotateHub } = await import('./rotate.mjs')
    const opts = parseRotateArgs(a.slice(1))
    if (opts.help) {
      console.log('사용법: hub rotate [--only owner,spectator,plugin] [--seats-only] [--ttl-days 90] [--skip-participants] [--rekey-vault] [--reload | --no-restart]')
      return
    }
    const res = await rotateHub({ home: HOME, port: PORT, dir: DIR, ...opts })
    console.log(`회전 완료 (mode=${res.mode}, server=${res.serverAction}, pid=${res.serverPid || '-'}, vault=${res.vaultFingerprint}${res.rekeyedVault ? ' [rekeyed]' : ''})`)
    for (const k of res.rotatedKeys) {
      console.log(`  key ${k.kind.padEnd(9)} len=${k.length} old=${k.oldFingerprint || '-'} -> new=${k.newFingerprint} expires=${k.expiresAt} (${k.ttlDays}d)`)
    }
    if (res.participants) {
      const sf = res.participants.syncedSeatFiles.map((x) => `${x.file}:${x.seats}`).join(', ') || '-'
      console.log(`  participants rooms=${res.participants.roomsRotated} tokens=${res.participants.participantsRotated} seats=${res.participants.totalSeatsSynced} (${sf})`)
    }
    if (res.verified.length) {
      console.log(`  verified     ${res.verified.map((v) => `${v.kind}:new=${v.newStatus}/old=${v.oldStatus ?? '-'}`).join(' ')}`)
    }
    return
  }
  if (c === 'open') { await up(); return openUrl(`http://127.0.0.1:${PORT}/#${ownerTok()}`) }
  if (c === 'desk') {
    for (let fails = 0; ;) {
      let l
      try { l = (await owner('GET', '/api/desk')).invites; fails = 0 } catch { if (++fails > 20) die('대화방 서버와 연결이 끊겼습니다'); await sleep(3000); continue }
      if (l.length) { await showInvites(l); console.log('\n다 보냈으면 aigit desk를 다시 백그라운드로 실행하세요.'); return }
    }
  }
  if (c === 'peers') { for (const m of (await owner('GET', '/api/peers')).machines) { console.log(`[${m.id}] ${m.error || ''}`); for (const s of m.sessions) console.log(`  ${s.name}  (${s.status})`) } return }
  if (c === 'show') {
    const r = await owner('GET', `/api/rooms/${a[1]}`)
    console.log(r.title || r.topic, '·', r.status, '· 진행자:', r.modName || '-', '· 차례:', r.turnName || '-')
    if (r.goal) console.log('목표:', r.goal)
    for (const p of r.people) console.log(`  ${p.name}@${p.machine}: ${p.state} ${p.error || ''}`)
    for (const m of r.messages) console.log(`[${m.from}] ${m.text}`)
    return
  }
  if (c === 'tell') return void await owner('POST', `/api/rooms/${a[1]}/tell`, { text: a.slice(2).join(' ') })
  if (c === 'end') return void await owner('POST', `/api/rooms/${a[1]}/end`, {})
  if (c === 'delete') {
    const rid = a[1]; if (!rid) die('사용법: hub delete <방ID>')
    const res = await owner('POST', `/api/rooms/${encodeURIComponent(rid)}/delete`, {})
    console.log(`휴지통으로 이동 완료: ${res.id || rid} (deletedAt=${res.deletedAt ? new Date(res.deletedAt).toISOString() : '-'}, 30일 후 퍼지 가능)`)
    return
  }
  if (c === 'trash') {
    const { listTrashedRooms, RETENTION_DAYS } = await import('./trash.mjs')
    const list = listTrashedRooms(HOME)
    if (!list.length) { console.log(`휴지통이 비어 있습니다 (보관 기간 ${RETENTION_DAYS}일).`); return }
    for (const r of list) {
      const state = !r.metaValid ? 'INVALID_META(kept)' : r.eligibleForPurge ? 'ELIGIBLE_FOR_PURGE' : `${r.daysRemaining}d_left`
      console.log(`${r.id}  deleted=${r.deletedAtIso || '-'}  msgs=${r.messageCount ?? '-'}  state=${state}  title=${r.title}`)
    }
    return
  }
  if (c === 'restore') {
    const rid = a[1]; if (!rid) die('사용법: hub restore <방ID>')
    // 서버가 실행 중이면 POST /api/trash/<id>/restore로 즉시 메모리 재로딩(무중단).
    // 서버가 꺼져 있으면 디스크에서 직접 복원(다음 서버 시작 시 자동 로딩).
    let alive = false
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/hello`, { signal: AbortSignal.timeout(1500) })
      const j = await r.json().catch(() => null)
      alive = r.ok && j?.app === 'agenttalk'
    } catch {}
    if (alive) {
      const res = await req('POST', `/api/trash/${encodeURIComponent(rid)}/restore`, {}, { token: ownerTok(), ms: 30000 })
      console.log(`복원 완료 (서버 즉시 반영): ${res.id} (${res.room?.title || res.room?.topic || res.id}, msgs=${res.room?.messages?.length ?? 0})`)
      return
    }
    const { restoreRoomFromTrash } = await import('./trash.mjs')
    const res = restoreRoomFromTrash(HOME, rid)
    console.log(`복원 완료 (오프라인 디스크 복원 — 서버 시작 시 로딩): ${res.id}`)
    return
  }
  if (c === 'purge') {
    const dryRun = a.includes('--dry-run') || a.includes('-n')
    const { purgeExpiredTrash } = await import('./trash.mjs')
    const res = purgeExpiredTrash(HOME, { dryRun })
    const tag = dryRun ? '퍼지 미리보기(dry-run)' : '퍼지 완료'
    console.log(`${tag}: retention=${res.retentionDays}d purged=${res.purged.length} kept=${res.kept.length} skipped=${res.skipped.length}`)
    for (const x of res.purged) console.log(`  ${dryRun ? 'would-purge' : 'purged'} ${x.id} deleted=${x.deletedAtIso} age=${x.ageDays}d title=${x.title}`)
    for (const x of res.skipped) console.log(`  skipped ${x.id} reason=${x.reason}`)
    return
  }
  if (c === 'workflow') {
    const { runWorkflowCli } = await import('./workflow.mjs')
    const code = await runWorkflowCli(a.slice(1), { home: HOME, port: PORT, dir: DIR })
    if (code) process.exit(code)
    return
  }
  die(HELP)
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) main(process.argv.slice(2)).catch((e) => die(`에이지트: ${e.message}`))
