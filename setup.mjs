// 에이지트 설치·연결(12-01 배포판). 터미널 명령(aigit setup …)과 화면(설정 패널, 서버의 /api/setup)이 같은 함수를 쓴다.
//   aigit setup               서버를 로그인할 때 자동으로 뜨게 등록하고 지금 띄운다(설정 파일이 없으면 만든다)
//   aigit connect <이름>       muse | aside | pickle | dots — 준비물을 확인하고(로그인 등) 그 다리를 자동 실행에 등록한다
//                             claude | codex | antigravity | gemini | cursor | kimi — 그 도구에 에이지트 MCP를 붙인다
//   aigit disconnect <이름>    그 다리·도구만 뺀다(기록·로그인은 남긴다)
//   aigit status              서버·다리·도구·준비물 상태
//   aigit uninstall           서버와 모든 다리를 자동 실행에서 뺀다(대화 기록·설정은 ~/.agenttalk에 남긴다)
// 자동 실행: 맥 launchd(~/Library/LaunchAgents), 윈도우 시작프로그램 폴더의 숨은 실행 스크립트(관리자 권한·콘솔 창 없음), 리눅스 systemd --user.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { DIR, HOME, settings } from './settings.mjs'

const PORT = Number(process.env.AGENTTALK_PORT || 48610)
const NODE = process.execPath
const WIN = process.platform === 'win32', MAC = process.platform === 'darwin'
// Windows에서 Claude Code·Codex·Gemini 등을 찾는 폴더: PATH에 더해 네이티브 설치(.local\bin)·npm 전역·winget 심(WindowsApps)·Programs. 날짜 2026-12-02: 윈도우에서 claude·codex가 「설치 안 됨」으로 떠 연결이 안 되던 것 고침
const WIN_DIRS = () => [path.join(os.homedir(), '.local', 'bin'), path.join(process.env.APPDATA || '', 'npm'), path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps'), path.join(process.env.LOCALAPPDATA || '', 'Programs', 'claude'), path.join(process.env.LOCALAPPDATA || '', 'Programs', 'codex')].filter(Boolean)
export const SERVICES = {
  server: { file: 'server.mjs', args: [], label: '대화방 서버' },
  muse: { file: 'muse-bridge.mjs', args: ['run'], label: '뮤즈' },
  aside: { file: 'aside-bridge.mjs', args: ['run'], label: 'Aside' },
  pickle: { file: 'pickle-bridge.mjs', args: ['run'], label: '피클' },
  dots: { file: 'dots-bridge.mjs', args: ['run'], label: 'Dots' },
  toolbridge: { file: 'tool-bridge.mjs', args: ['run'], label: '도구 다리' },   // Claude Code·Codex·Gemini를 초대 목록에 띄우고 차례마다 돌린다(12-02)
}
const prefix = () => settings().servicePrefix || 'com.aigit.'   // 서비스 이름 앞부분(만든 사람 PC는 옛 이름 com.lean.agenttalk- 를 설정으로 씀)
const label = (k) => prefix() + (k === 'server' ? 'server' : k + '-bridge')

// ---- 준비물 ----
function which(cmd) {
  const extra = WIN ? WIN_DIRS() : [path.join(os.homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin']
  for (const d of [...(process.env.PATH || '').split(path.delimiter), ...extra].filter(Boolean)) {
    for (const f of WIN ? [cmd + '.exe', cmd + '.cmd', cmd + '.bat'] : [cmd]) { const p = path.join(d, f); try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p } catch {} }
  }
  return null
}
// 윈도우의 .cmd(npm으로 깐 codex·gemini 등)는 셸 없이 못 띄운다(검수 중간 2). 인자는 큰따옴표로 묶어 넘긴다
function exec(bin, args, opt = {}) {
  if (WIN && /\.(cmd|bat)$/i.test(bin)) return spawnSync(`"${bin}" ${args.map((a) => `"${String(a).replace(/"/g, '""')}"`).join(' ')}`, { ...opt, shell: true, windowsHide: true })
  return spawnSync(bin, args, { ...opt, windowsHide: true })
}
export const nodeOk = () => { const [a, b] = process.versions.node.split('.').map(Number); return a > 22 || (a === 22 && b >= 18) }   // 피클 연결 코드(.ts)를 그대로 읽으려면 22.18 이상
export function asideState() {
  const bin = process.env.ASIDE_BIN || which('aside')
  if (!bin) return { ok: false, need: 'install', why: 'Aside 브라우저와 명령줄 도구가 필요합니다(https://aside.com, Aside 설정에서 CLI 설치).' }
  const r = exec(bin, ['session', 'list'], { encoding: 'utf8', timeout: 20000 })
  if (r.status !== 0) return { ok: false, bin, need: 'login', why: 'Aside 명령줄 로그인이 필요합니다. 터미널에서 aside login 을 실행한 뒤 Aside 앱 설정 > 계정 > 기기에서 확인해 주세요.' }
  return { ok: true, bin }
}
export const pickleLogged = () => fs.existsSync(path.join(HOME, 'pickle-session.json'))
export const dotsReady = () => { try { return !!JSON.parse(fs.readFileSync(path.join(HOME, 'dots.json'), 'utf8')).channel } catch { return false } }

// ---- 자동 실행 등록(agent-hub 포크에서 비활성화: start-hub.sh로 수동 관리) ----
const plistPath = (k) => path.join(os.homedir(), 'Library/LaunchAgents', label(k) + '.plist')
const unitPath = (k) => path.join(os.homedir(), '.config/systemd/user', label(k) + '.service')
const startupDir = () => path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData/Roaming'), 'Microsoft/Windows/Start Menu/Programs/Startup')
const vbsPath = (k) => path.join(startupDir(), `${label(k)}.vbs`)
function install(k) {
  const s = SERVICES[k]
  console.log(`[agent-hub] 자동 실행 등록이 비활성화되어 있습니다(install 건너뜀: ${s ? s.label : k}; start-hub.sh로 관리하세요).`)
}
function remove(k) {
  const s = SERVICES[k]
  console.log(`[agent-hub] 자동 실행 등록이 비활성화되어 있습니다(remove 건너뜀: ${s ? s.label : k}).`)
}
export function installed(k) { return fs.existsSync(MAC ? plistPath(k) : WIN ? vbsPath(k) : unitPath(k)) }
const running = (k) => { const f = path.join(HOME, `${k}-bridge.pid`); try { process.kill(Number(fs.readFileSync(f, 'utf8')), 0); return true } catch { return false } }
export async function hello() { try { const r = await fetch(`http://127.0.0.1:${PORT}/api/hello`, { signal: AbortSignal.timeout(2000) }); const j = await r.json(); return j.app === 'agenttalk' ? j : null } catch { return null } }
const serverUp = async () => !!(await hello())
async function waitServer() { for (let i = 0; i < 60; i++) { if (await serverUp()) return true; await new Promise((k) => setTimeout(k, 250)) } return false }
function kick(k) {
  const s = SERVICES[k]
  console.log(`[agent-hub] 자동 실행 재시작이 비활성화되어 있습니다(kick 건너뜀: ${s ? s.label : k}).`)
}
function ensureBridge(k) { if (!installed(k)) install(k); else kick(k) }
export function serverRestartCmd() {
  console.log('[agent-hub] 자동 실행 등록이 비활성화되어 있습니다(serverRestartCmd 없음).')
  return null
}
export function restartAll() {
  restartBridges()
  const c = serverRestartCmd()
  if (!c) return setTimeout(() => process.exit(0), 300)
}
export function restartBridges() {
  for (const k of ['muse', 'aside', 'pickle', 'dots', 'toolbridge']) {
    if (!installed(k)) continue
    kick(k)
  }
}

// ---- 다른 도구에 MCP 붙이기 ----
const MCP = () => path.join(DIR, 'mcp.mjs')
// 설정 파일 고치기: 읽지 못하면(주석·끝 쉼표·깨짐) 건드리지 않고 멈춘다. 고치기 전에 원본을 옆에 남긴다(검수 높음 2)
function jsonEdit(f, fn) {
  let j = {}
  if (fs.existsSync(f)) {
    const raw = fs.readFileSync(f, 'utf8')
    try { j = raw.trim() ? JSON.parse(raw) : {} } catch { throw new Error(`${f}를 읽지 못해 건드리지 않았습니다(주석이나 끝 쉼표가 있는 것 같습니다). 그 파일의 mcpServers에 aigit 항목을 직접 넣어 주세요: command "${NODE}", args ["${MCP()}"]`) }
    fs.writeFileSync(f + '.bak-aigit', raw)
  }
  fn(j); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify(j, null, 2)); fs.renameSync(f + '.tmp', f)
}
export const TOOLS = {
  // Claude Code: 로컬 포크 폴더를 마켓플레이스로 써서 플러그인을 깐다(upstream 원격 가져오기 없음)
  claude: { label: 'Claude Code', bin: 'claude', add: (b) => { exec(b, ['plugin', 'marketplace', 'add', DIR], { encoding: 'utf8', timeout: 60000 }); return exec(b, ['plugin', 'install', 'aigit@aigit'], { encoding: 'utf8', timeout: 120000 }) }, del: (b) => exec(b, ['plugin', 'uninstall', 'aigit@aigit'], { encoding: 'utf8', timeout: 60000 }), has: (b) => /aigit@aigit/.test(exec(b, ['plugin', 'list'], { encoding: 'utf8', timeout: 30000 }).stdout || '') },
  codex: { label: 'Codex', bin: 'codex', add: (b) => { exec(b, ['mcp', 'remove', 'aigit'], { stdio: 'ignore' }); return exec(b, ['mcp', 'add', 'aigit', '--env', 'AIGIT_CLIENT=codex', '--', NODE, MCP()], { encoding: 'utf8' }) }, del: (b) => exec(b, ['mcp', 'remove', 'aigit'], { encoding: 'utf8' }), has: () => /\[mcp_servers\.aigit\]/.test(read(path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml'))) },
  antigravity: { label: 'Antigravity', bin: 'agy', add: (b) => { exec(b, ['mcp', 'remove', 'aigit'], { stdio: 'ignore' }); return exec(b, ['mcp', 'add', '--env', 'AIGIT_CLIENT=antigravity', 'aigit', NODE, MCP()], { encoding: 'utf8' }) }, del: (b) => exec(b, ['mcp', 'remove', 'aigit'], { encoding: 'utf8' }), has: (b) => /\baigit\b/.test(exec(b, ['mcp', 'list'], { encoding: 'utf8', timeout: 15000 }).stdout || '') },
  gemini: { label: 'Gemini CLI', bin: 'gemini', add: (b) => { exec(b, ['mcp', 'remove', '--scope', 'user', 'aigit'], { stdio: 'ignore' }); return exec(b, ['mcp', 'add', '--scope', 'user', '-e', 'AIGIT_CLIENT=gemini', 'aigit', NODE, MCP()], { encoding: 'utf8' }) }, del: (b) => exec(b, ['mcp', 'remove', '--scope', 'user', 'aigit'], { encoding: 'utf8' }), has: () => /"aigit"/.test(read(path.join(os.homedir(), '.gemini/settings.json'))) },
  cursor: { label: 'Cursor', file: () => path.join(os.homedir(), '.cursor/mcp.json'), client: 'cursor', app: MAC ? '/Applications/Cursor.app' : null },
  kimi: { label: 'Kimi Code', file: () => path.join(os.homedir(), '.kimi-code/mcp.json'), client: 'kimi', bin: 'kimi' },
}
const read = (f) => { try { return fs.readFileSync(f, 'utf8') } catch { return '' } }
function toolState(k) {
  const t = TOOLS[k]
  if (t.file) { const found = fs.existsSync(path.dirname(t.file())) || (t.app && fs.existsSync(t.app)) || (t.bin && !!which(t.bin)); let on = false; try { on = !!JSON.parse(read(t.file()) || '{}').mcpServers?.aigit } catch {} return { found: !!found, connected: on } }
  const b = which(t.bin); return { found: !!b, connected: !!b && !!t.has(b) }
}
function connectTool(k, on = true) {
  const t = TOOLS[k]
  if (t.file) { jsonEdit(t.file(), (j) => { j.mcpServers ??= {}; if (on) j.mcpServers.aigit = { command: NODE, args: [MCP()], env: { AIGIT_CLIENT: t.client } }; else delete j.mcpServers.aigit }); return `${t.label}: ${on ? '에이지트 도구를 붙였습니다. 그 앱을 다시 켜면 보입니다.' : '에이지트 도구를 뺐습니다.'}` }
  const b = which(t.bin); if (!b) throw new Error(`${t.label}(${t.bin})를 찾지 못했습니다. 먼저 설치해 주세요.`)
  const r = on ? t.add(b) : t.del(b)
  if (r.status !== 0) throw new Error(`${t.label}: ${(r.stderr || r.stdout || r.error?.message || '실패').toString().trim().slice(0, 300)}`)
  return `${t.label}: ${on ? (k === 'claude' ? '에이지트 플러그인을 깔았습니다. 새 세션부터 aigit_ 도구가 보입니다.' : '에이지트 도구를 붙였습니다. 새 세션부터 aigit_ 도구가 보입니다.') : '에이지트 도구를 뺐습니다.'}`
}

// 터미널에서 aigit로 부를 수 있게: PATH에 있는 ~/.local/bin에 링크(이미 다른 aigit가 있으면 건드리지 않음)
function linkCli() {
  if (WIN) return `터미널 명령: "${path.join(DIR, 'aigit.cmd')}"`
  const bin = path.join(os.homedir(), '.local/bin'), f = path.join(bin, 'aigit')
  try { if (fs.realpathSync(f) === fs.realpathSync(path.join(DIR, 'aigit'))) return '' } catch {}
  if (fs.existsSync(f) || !(process.env.PATH || '').split(path.delimiter).includes(bin)) return `터미널 명령: ${path.join(DIR, 'aigit')}`
  fs.mkdirSync(bin, { recursive: true }); fs.symlinkSync(path.join(DIR, 'aigit'), f); return `터미널에서 aigit 명령을 쓸 수 있습니다(${f}).`
}

// ---- 동작(화면·터미널 공용, 결과 문장을 돌려주고 실패는 throw) ----
// inServer: 서버 안에서 부름(설정 패널). 이때는 지금 도는 서버를 내리지 않고 자동 실행만 등록한다
export async function setup({ inServer = false } = {}) {
  const out = []
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 })
  const cf = path.join(HOME, 'config.json')
  if (!fs.existsSync(cf)) { fs.writeFileSync(cf, fs.readFileSync(path.join(DIR, 'config.example.json')), { mode: 0o600 }); out.push(`설정 파일을 만들었습니다: ${cf}`) }
  if (!installed('server')) {
    const h = await hello()
    if (h && h.dir && path.resolve(h.dir) !== path.resolve(DIR)) out.push(`다른 자리(${h.dir})의 대화방 서버가 돌고 있어 그대로 둡니다.`)
    else {
      if (h?.pid && !inServer) { try { process.kill(h.pid) } catch {} for (let i = 0; i < 40 && await serverUp(); i++) await new Promise((k) => setTimeout(k, 100)) }   // 필요할 때 띄운 같은 자리 서버는 내리고 자동 실행으로 다시
      install('server'); out.push('대화방 서버가 로그인할 때 뜨게 등록했습니다.')
    }
  }
  if (!(await waitServer())) throw new Error(`대화방 서버가 뜨지 않았습니다: ${path.join(HOME, 'server.out')}`)
  const l = linkCli(); if (l) out.push(l)
  return out.join('\n')
}
export async function connect(k, { inServer = false, interactive = false } = {}) {
  if (TOOLS[k]) { const msg = connectTool(k)   // 도구는 MCP 경로만 적으면 됨(서버는 도구가 처음 부를 때 뜸)
    if (['claude', 'codex', 'gemini'].includes(k)) { if (!installed('server') && !inServer) await setup({ inServer }).catch(() => {}); ensureBridge('toolbridge') }   // 헤드리스 도구를 연결하면 도구 다리를 켠다(초대 목록에 뜨고 차례마다 돌린다)
    return msg }
  if (!SERVICES[k] || k === 'server') throw new Error(`연결할 수 있는 것: muse, aside, pickle, ${Object.keys(TOOLS).join(', ')}`)
  const pre = installed('server') ? '' : await setup({ inServer })
  if (k === 'muse' || k === 'aside') { const a = asideState(); if (!a.ok) throw new Error(a.why) }
  if (k === 'dots' && !dotsReady()) throw new Error('설정 화면의 Dots에서 슬랙 토큰을 넣고 닷과의 DM을 먼저 골라 주세요.')
  if (k === 'pickle') {
    if (!nodeOk()) throw new Error(`피클 연결에는 Node 22.18 이상이 필요합니다(지금 ${process.versions.node}).`)
    if (!pickleLogged()) {
      if (!interactive) throw new Error('피클 로그인이 먼저 필요합니다.')
      const r = spawnSync(NODE, [path.join(DIR, 'pickle-bridge.mjs'), 'login'], { stdio: 'inherit' })
      if (r.status !== 0 || !pickleLogged()) throw new Error('피클 로그인을 마치지 못했습니다.')
    }
  }
  install(k)
  return [pre, `${SERVICES[k].label}를 연결했습니다.${k === 'muse' ? ' Aside 브라우저에서 muse.ai에 로그인되어 있어야 대화합니다.' : ''}`].filter(Boolean).join('\n')
}
export function disconnect(k) {
  if (TOOLS[k]) { const msg = connectTool(k, false); if (['claude', 'codex', 'gemini'].includes(k) && !['claude', 'codex', 'gemini'].some((t) => t !== k && which(TOOLS[t].bin)) && installed('toolbridge')) remove('toolbridge'); return msg }
  if (!SERVICES[k] || k === 'server') throw new Error('뺄 수 있는 것: muse, aside, pickle, ' + Object.keys(TOOLS).join(', '))
  remove(k); return `${SERVICES[k].label} 연결을 뺐습니다.`
}
export async function statusData() {
  const a = asideState(), h = await hello()
  return {
    server: { up: !!h, autostart: installed('server'), dir: DIR, version: h?.version || null },
    agents: Object.fromEntries(['pickle', 'muse', 'aside', 'dots'].map((k) => [k, { label: SERVICES[k].label, connected: installed(k), running: running(k),
      ready: k === 'pickle' ? pickleLogged() : k === 'dots' ? dotsReady() : a.ok, need: k === 'dots' ? (dotsReady() ? null : 'token') : k === 'pickle' ? (nodeOk() ? (pickleLogged() ? null : 'login') : 'node') : (a.ok ? null : a.need), why: k === 'dots' ? null : k === 'pickle' ? (nodeOk() ? null : `Node 22.18 이상 필요(지금 ${process.versions.node})`) : (a.ok ? null : a.why) }])),
    tools: Object.fromEntries(Object.keys(TOOLS).map((k) => [k, { label: TOOLS[k].label, ...toolState(k) }])),
    node: process.versions.node, platform: process.platform, config: path.join(HOME, 'config.json'),
  }
}
export function uninstall() { for (const k of Object.keys(SERVICES)) remove(k); return `자동 실행을 모두 뺐습니다. 대화 기록과 설정은 ${HOME}에 남아 있습니다.` }

// ---- 터미널 ----
// 설치(aigit setup) 끝에 한 번만: GitHub 별을 눌러 줄지 묻는다. 「y」일 때만 누른다(12-02)
async function askStar() {
  const St = await import('./star.mjs'); if (St.asked() || !process.stdin.isTTY) return
  const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout })
  const a = (await rl.question(`\n에이지트가 마음에 드시면 GitHub에서 별(★)을 눌러 주실래요? 내 GitHub 계정으로 ${St.URL} 에 별을 누릅니다. [y/N] `)).trim().toLowerCase(); rl.close()
  const r = await St.answer(a === 'y' || a === 'yes' || a === 'ㅛ')
  console.log(r.starred ? '별을 눌렀습니다. 고맙습니다!' : r.url ? `GitHub CLI(gh)로 누르지 못했습니다. 여기서 직접 눌러 주세요: ${r.url}` : '알겠습니다. 다시 묻지 않습니다.')
}
export async function run(a) {
  const [c, k] = a, say = (t) => t && console.log(t)
  try {
    if (c === 'setup') { say(await setup()); return askStar() }
    if (c === 'connect') return say(await connect(k, { interactive: true }))
    if (c === 'disconnect') return say(disconnect(k))
    if (c === 'uninstall') return say(uninstall())
    if (c === 'status') {
      const s = await statusData()
      say(`대화방 서버: ${s.server.up ? '켜짐' : '꺼짐'}${s.server.autostart ? ' · 자동 실행 등록됨' : ''} · 프로그램 위치 ${s.server.dir}`)
      for (const x of Object.values(s.agents)) say(`${x.label}: ${x.connected ? '연결됨' : '연결 안 됨'} · ${x.running ? '돌고 있음' : '멈춤'}${x.why ? ' · ' + x.why : x.need === 'login' ? ' · 로그인 필요' : ''}`)
      for (const x of Object.values(s.tools)) say(`${x.label}: ${x.connected ? '연결됨' : x.found ? '연결 안 됨' : '설치 안 됨'}`)
      return say(`Node ${s.node} · 설정 ${s.config}`)
    }
  } catch (e) { console.error('에이지트:', e.message); process.exit(1) }
}
