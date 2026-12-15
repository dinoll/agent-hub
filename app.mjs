// 프로그램 자리 맞추기(12-01 배포판): 플러그인은 Claude가 정한 캐시 폴더에 깔리고 업데이트 때마다 그 자리가 바뀐다.
// 서버·다리·자동 실행은 고정 자리(~/.agenttalk/app)에서 돌게 하고, 플러그인이 새 판이면 그 자리로 복사한다.
// 설정 "app"으로 자리를 직접 정한 PC(만든 사람의 개발 폴더)는 절대 복사·교체하지 않는다(검수 높음 1: 개발 폴더가 지워질 뻔함).
import fs from 'node:fs'
import path from 'node:path'
import { DIR, HOME, settings } from './settings.mjs'

const SKIP = new Set(['.git', 'test', 'node_modules', '.uploads', '.DS_Store', 'target'])
export const version = (d) => { try { return JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')).version } catch { return null } }
// a가 b보다 새 판인가(1.2.10 > 1.2.9). 판 번호가 없으면 새 판으로 보지 않는다
export const newer = (a, b) => { if (!a) return false; if (!b) return true; const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0) } return false }
// 업데이트 뒤 뜨지 않아 되돌린 판(~/.agenttalk/update-failed.json). 그 판은 플러그인에서 다시 복사하지 않는다(재검수 중간)
const failed = () => { try { return JSON.parse(fs.readFileSync(path.join(HOME, 'update-failed.json'), 'utf8')).version || null } catch { return null } }
export function appDir() { return settings().app || path.join(HOME, 'app') }
export function ensureApp() {
  if (settings().app) return { dir: settings().app, changed: false, pinned: true }   // 직접 정한 자리: 손대지 않는다
  const target = path.join(HOME, 'app')
  const same = (() => { try { return fs.realpathSync(target) === fs.realpathSync(DIR) } catch { return false } })()
  if (same) return { dir: DIR, changed: false }
  if (fs.existsSync(path.join(target, 'server.mjs')) && (!newer(version(DIR), version(target)) || version(DIR) === failed())) return { dir: target, changed: false }   // 같거나 더 새 판(버튼 업데이트로 받은 판)이면 옛 플러그인으로 덮지 않는다(12-02)
  if (fs.existsSync(path.join(target, '.git'))) throw new Error(`${target}에 .git이 있어 덮어쓰지 않습니다(개발 폴더면 설정 "app"으로 지정해 주세요)`)
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 })
  const tmp = target + '.new-' + process.pid, old = target + '.old-' + process.pid
  fs.rmSync(tmp, { recursive: true, force: true })
  fs.cpSync(DIR, tmp, { recursive: true, filter: (src) => !SKIP.has(path.basename(src)) })
  const had = fs.existsSync(target)
  if (had) fs.renameSync(target, old)
  try { fs.renameSync(tmp, target) } catch (e) { if (had) fs.renameSync(old, target); fs.rmSync(tmp, { recursive: true, force: true }); throw e }   // 실패하면 옛 판을 되돌린다(검수 낮음 3)
  if (had) fs.rmSync(old, { recursive: true, force: true })
  return { dir: target, changed: true }
}
