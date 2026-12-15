// GitHub 별(12-02): 처음 한 번만 묻고, 사용자가 「예」를 눌렀을 때만 그 사람의 GitHub 계정으로 별을 누른다.
// 묻지 않고 누르지 않는다(동의 없는 별은 GitHub 약관 위반이고 신뢰를 잃는다). 답은 ~/.agenttalk/star.json에 남겨 다시 묻지 않는다.
// gh(GitHub CLI)가 로그인되어 있으면 그걸로 누르고, 없으면 저장소 주소를 돌려줘 화면이 열게 한다.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { HOME } from './settings.mjs'

export const REPO = 'beyondworks/aigit', URL = `https://github.com/${REPO}`
const F = () => path.join(HOME, 'star.json')
export const asked = () => !!process.env.AIGIT_NO_STAR_ASK || fs.existsSync(F())
export function record(yes, starred) { fs.mkdirSync(HOME, { recursive: true, mode: 0o700 }); fs.writeFileSync(F(), JSON.stringify({ yes: !!yes, starred: !!starred, at: Date.now() }), { mode: 0o600 }) }

function run(cmd, args, ms = 15000) {
  return new Promise((ok) => {
    let c; try { c = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }) } catch (e) { return ok({ code: -1, out: '', err: e.message }) }
    let out = '', err = ''; const t = setTimeout(() => { c.kill(); ok({ code: -1, out, err: 'timeout' }) }, ms)
    c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (err += d))
    c.on('error', (e) => { clearTimeout(t); ok({ code: -1, out, err: e.message }) }); c.on('close', (code) => { clearTimeout(t); ok({ code, out, err }) })
  })
}
const GH = () => process.env.GH_BIN || ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh', 'C:\\Program Files\\GitHub CLI\\gh.exe'].find((c) => c === 'gh' || fs.existsSync(c))

// 사용자가 「예」를 눌렀을 때만 부른다
export async function star() {
  const r = await run(GH(), ['api', '--method', 'PUT', '-H', 'Accept: application/vnd.github+json', `/user/starred/${REPO}`])
  return r.code === 0
}
export async function answer(yes) {
  if (!yes) { record(false, false); return { starred: false } }
  const starred = await star(); record(true, starred)
  return { starred, url: starred ? null : URL }   // gh가 없거나 로그인 안 됐으면 화면이 저장소를 열어 직접 누르게
}
