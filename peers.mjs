// 이 컴퓨터의 Claude 세션 목록(peers.py와 같은 결과, 12-01 배포판: 파이썬 없이). 이름·상태만 읽고 열쇠 파일은 읽지 않는다.
// 떠 있는 세션(~/.claude/sessions)에 더해, 데스크톱 앱이 기억하는 쉬는 세션(보관하지 않은 것)도 넣는다. 원격 PC는 여전히 peers.py를 SSH로 돌린다.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return null } }
const ls = (d) => { try { return fs.readdirSync(d) } catch { return [] } }
const alive = (pid) => { try { process.kill(Number(pid), 0); return true } catch (e) { return e.code === 'EPERM' } }
const appDir = () => process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Application Support/Claude') : process.platform === 'win32' ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData/Roaming'), 'Claude') : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Claude')

export function localPeers() {
  const live = {}, byid = {}, seen = new Set(), out = []
  const sd = path.join(os.homedir(), '.claude/sessions')
  for (const f of ls(sd).filter((x) => x.endsWith('.json'))) { const d = readJson(path.join(sd, f)); if (d && d.pid && alive(d.pid) && d.name && d.messagingSocketPath) live[d.sessionId] = d }
  const cs = path.join(appDir(), 'claude-code-sessions')
  for (const a of ls(cs)) for (const b of ls(path.join(cs, a))) for (const f of ls(path.join(cs, a, b)).filter((x) => /^local_.*\.json$/.test(x))) {
    const d = readJson(path.join(cs, a, b, f)); if (!d || !String(d.sessionId || '').startsWith('local_')) continue
    if (byid[d.sessionId] && (byid[d.sessionId].lastActivityAt || 0) >= (d.lastActivityAt || 0)) continue   // 계정 폴더마다 같은 세션 파일이 있을 수 있다
    byid[d.sessionId] = d
  }
  for (const d of Object.values(byid)) {
    if (d.isArchived) continue
    const l = live[d.cliSessionId] || Object.values(live).find((x) => x.hostSessionId === d.sessionId)
    if (l) seen.add(l.sessionId)
    out.push({ sessionId: l ? l.sessionId : null, appId: d.sessionId, name: (d.title || l?.name || '').trim() || '이름 없는 세션', status: l ? (l.status ?? null) : 'resting', bridgeSessionId: l?.bridgeSessionId ?? null, last: d.lastActivityAt || 0 })
  }
  const gone = new Set(Object.keys(byid).filter((i) => byid[i].isArchived))
  for (const [k, d] of Object.entries(live)) {   // 앱 밖(터미널)에서 띄운 세션. 보관한 세션은 떠 있어도 넣지 않는다
    if (!seen.has(k) && !gone.has(d.hostSessionId) && ![...gone].some((i) => byid[i].cliSessionId === k)) out.push({ sessionId: k, appId: d.hostSessionId ?? null, name: d.name, status: d.status ?? null, bridgeSessionId: d.bridgeSessionId ?? null, last: d.updatedAt || 0 })
  }
  return out.sort((x, y) => (x.status === 'resting') - (y.status === 'resting') || (y.last || 0) - (x.last || 0))
}
