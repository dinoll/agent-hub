// 배포판(12-01): 사용자별 설정, 고정 자리 복사, 다른 도구 MCP 붙이기, Node 명령. 실제 자동 실행(launchd)은 건드리지 않는다
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawnSync } from 'node:child_process'
const D = path.resolve(import.meta.dirname, '..')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aigit-dist-'))
const node = (code, env) => spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: D, env: { ...process.env, ...env }, encoding: 'utf8' })

test('방 주인 이름: 설정이 없으면 일반 이름, 있으면 그 이름', () => {
  const H = tmp()
  assert.equal(node("import { ownerName } from './settings.mjs'; console.log(ownerName())", { AGENTTALK_HOME: H }).stdout.trim(), '방 주인')
  fs.writeFileSync(path.join(H, 'config.json'), JSON.stringify({ owner: '지수님' }))
  assert.equal(node("import { ownerName } from './settings.mjs'; console.log(ownerName())", { AGENTTALK_HOME: H }).stdout.trim(), '지수님')
})

test('고정 자리: 판이 다르면 복사하고(시험·.git 빼고), 같으면 그대로', () => {
  const H = tmp()
  const r1 = JSON.parse(node("import { ensureApp } from './app.mjs'; console.log(JSON.stringify(ensureApp()))", { AGENTTALK_HOME: H }).stdout)
  assert.equal(r1.changed, true); assert.equal(r1.dir, path.join(H, 'app'))
  assert.ok(fs.existsSync(path.join(H, 'app', 'server.mjs'))); assert.ok(!fs.existsSync(path.join(H, 'app', 'test'))); assert.ok(!fs.existsSync(path.join(H, 'app', '.git')))
  const r2 = JSON.parse(node("import { ensureApp } from './app.mjs'; console.log(JSON.stringify(ensureApp()))", { AGENTTALK_HOME: H }).stdout)
  assert.equal(r2.changed, false)
  fs.writeFileSync(path.join(H, 'config.json'), JSON.stringify({ app: D }))   // 만든 사람 PC: 개발 폴더에서 그대로
  assert.equal(JSON.parse(node("import { ensureApp } from './app.mjs'; console.log(JSON.stringify(ensureApp()))", { AGENTTALK_HOME: H }).stdout).dir, D)
})

test('Cursor에 붙이고 빼기: 다른 항목은 그대로', () => {
  const HOME = tmp(); fs.mkdirSync(path.join(HOME, '.cursor')); fs.writeFileSync(path.join(HOME, '.cursor/mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }))
  const env = { HOME, AGENTTALK_HOME: path.join(HOME, '.agenttalk'), AGENTTALK_PORT: '48977' }
  fs.mkdirSync(env.AGENTTALK_HOME); fs.writeFileSync(path.join(env.AGENTTALK_HOME, 'config.json'), JSON.stringify({ app: D }))
  const code = (c) => `import { run } from './setup.mjs'; globalThis.fetch = async () => ({ json: async () => ({ app: 'agenttalk' }) }); await run(${JSON.stringify(c)})`
  assert.equal(node(code(['connect', 'cursor']), env).status, 0)
  let j = JSON.parse(fs.readFileSync(path.join(HOME, '.cursor/mcp.json'), 'utf8'))
  assert.equal(j.mcpServers.other.command, 'x'); assert.deepEqual(j.mcpServers.aigit.args, [path.join(D, 'mcp.mjs')]); assert.equal(j.mcpServers.aigit.env.AIGIT_CLIENT, 'cursor')
  assert.equal(node(code(['disconnect', 'cursor']), env).status, 0)
  j = JSON.parse(fs.readFileSync(path.join(HOME, '.cursor/mcp.json'), 'utf8')); assert.equal(j.mcpServers.aigit, undefined); assert.equal(j.mcpServers.other.command, 'x')
})

test('Node 명령: 도움말과 초대코드 검사(파이썬 없이)', () => {
  const H = tmp(); fs.writeFileSync(path.join(H, 'config.json'), JSON.stringify({ app: D }))
  const h = spawnSync(process.execPath, [path.join(D, 'aigit.mjs'), '--help'], { env: { ...process.env, AGENTTALK_HOME: H }, encoding: 'utf8' })
  assert.equal(h.status, 0); assert.match(h.stdout, /참가자: aigit wait/)
  const b = spawnSync(process.execPath, [path.join(D, 'aigit.mjs'), 'say', 'nope'], { env: { ...process.env, AGENTTALK_HOME: H }, encoding: 'utf8' })
  assert.notEqual(b.status, 0); assert.match(b.stderr, /초대코드가 필요합니다/)
})

test('세션 목록(peers.mjs): 모양이 peers.py와 같다', () => {
  const l = JSON.parse(node("import { localPeers } from './peers.mjs'; console.log(JSON.stringify(localPeers()))", {}).stdout)
  assert.ok(Array.isArray(l)); for (const x of l) { assert.ok('name' in x && 'status' in x && 'appId' in x && 'sessionId' in x) }
})

test('검수 높음 1: 설정에 자리(app)를 정한 PC는 판이 달라도 복사·삭제하지 않는다', () => {
  const H = tmp(), dev = tmp(); fs.mkdirSync(path.join(dev, '.git')); fs.writeFileSync(path.join(dev, 'package.json'), '{"version":"0.0.1"}'); fs.writeFileSync(path.join(dev, 'keep.txt'), 'x')
  fs.writeFileSync(path.join(H, 'config.json'), JSON.stringify({ app: dev }))
  const r = JSON.parse(node("import { ensureApp } from './app.mjs'; console.log(JSON.stringify(ensureApp()))", { AGENTTALK_HOME: H }).stdout)
  assert.equal(r.changed, false); assert.equal(r.dir, dev); assert.ok(fs.existsSync(path.join(dev, '.git'))); assert.ok(fs.existsSync(path.join(dev, 'keep.txt')))
})

test('검수 높음 2: 읽지 못하는 설정 파일(주석·끝 쉼표)은 건드리지 않는다', () => {
  const HOME = tmp(); fs.mkdirSync(path.join(HOME, '.cursor')); const f = path.join(HOME, '.cursor/mcp.json'), raw = '{\n  // my servers\n  "mcpServers": { "other": { "command": "x" }, }\n}'
  fs.writeFileSync(f, raw)
  const env = { HOME, AGENTTALK_HOME: path.join(HOME, '.agenttalk'), AGENTTALK_PORT: '48977' }
  fs.mkdirSync(env.AGENTTALK_HOME); fs.writeFileSync(path.join(env.AGENTTALK_HOME, 'config.json'), JSON.stringify({ app: D }))
  const r = node(`import { disconnect } from './setup.mjs'; try { await (await import('./setup.mjs')).connect('cursor', { inServer: true }) } catch (e) { console.log('ERR', e.message) }`, { ...env })
  assert.match(r.stdout, /ERR .*읽지 못해 건드리지 않았습니다/); assert.equal(fs.readFileSync(f, 'utf8'), raw)
})

test('@all·@모두는 방의 모든 참가자를 부르고, 메일 주소는 부르지 않는다', async () => {
  const R = await import('../room.mjs')
  const r = { people: [{ id: 'a', name: '카맥 - 코어', state: 'joined' }, { id: 'b', name: '케이시 - 크리에이터', state: 'joined' }] }
  assert.deepEqual(R.called(r, '@all 의견 줘').sort(), ['a', 'b']); assert.deepEqual(R.called(r, '@모두 봐줘').sort(), ['a', 'b'])
  assert.deepEqual(R.called(r, 'me@all.com 보내'), []); assert.deepEqual(R.called(r, '@케이시 확인'), ['b'])
})
