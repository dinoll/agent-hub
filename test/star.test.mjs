// GitHub 별(12-02): 묻기 전엔 누르지 않고, 「예」일 때만 gh로 누르며, 답하면 다시 묻지 않는다. 진짜 GitHub는 건드리지 않는다(가짜 gh)
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigit-star-')), log = path.join(dir, 'gh.log'), gh = path.join(dir, 'gh')
fs.writeFileSync(gh, `#!/bin/sh\necho "$*" >> "${log}"\n[ -n "$GH_FAIL" ] && exit 1\nexit 0\n`, { mode: 0o755 })
process.env.GH_BIN = gh; process.env.AGENTTALK_HOME = path.join(dir, 'home'); delete process.env.AIGIT_NO_STAR_ASK
const S = await import('../star.mjs')
const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '')

test('처음엔 묻고, 「아니요」(창 닫기)면 누르지 않고 다시 묻지 않음', async () => {
  assert.equal(S.asked(), false)
  assert.deepEqual(await S.answer(false), { starred: false })
  assert.equal(calls(), ''); assert.equal(S.asked(), true)
})
test('「예」면 그 사람 계정으로 이 저장소에만 별', async () => {
  fs.rmSync(path.join(dir, 'home', 'star.json'))
  const r = await S.answer(true); assert.equal(r.starred, true)
  assert.match(calls(), /api --method PUT .*\/user\/starred\/beyondworks\/aigit/); assert.equal(S.asked(), true)
})
test('gh로 못 누르면 저장소 주소를 돌려줘 직접 누르게', async () => {
  fs.rmSync(path.join(dir, 'home', 'star.json')); process.env.GH_FAIL = '1'
  try { const r = await S.answer(true); assert.equal(r.starred, false); assert.equal(r.url, 'https://github.com/beyondworks/aigit') } finally { delete process.env.GH_FAIL }
})
