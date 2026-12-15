// Chunk 3b-2 verification tests: deleted modules/endpoints, ui-chat.html always served, no PORT+20 listener, setup.mjs no-op auto-start
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { serverRestartCmd, statusData } from '../setup.mjs'

const D = path.resolve(import.meta.dirname, '..')
const nap = (ms) => new Promise((k) => setTimeout(k, ms))

test('removed files do not exist in fork', () => {
  const gone = [
    'orca-relay.mjs',
    'office-sync.mjs',
    'webguest.mjs',
    'guestmcp.mjs',
    'ui.html',
    'update.mjs',
    'passkey',
    'pickle-passkey.mjs',
    path.join('vendor', 'openpickle'),
  ]
  for (const rel of gone) {
    assert.equal(fs.existsSync(path.join(D, rel)), false, `${rel} should be removed`)
  }
})

test('setup.mjs serverRestartCmd is a safe no-op returning null', () => {
  assert.equal(serverRestartCmd(), null)
  assert.equal(typeof statusData, 'function')
})

test('server serves ui-chat.html even with AGENTTALK_OLD_UI=1, rejects removed endpoints, and does not open PORT+20', { timeout: 30000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-3b2-'))
  const PORT = 48966
  const s = spawn('node', [path.join(D, 'server.mjs')], {
    env: {
      ...process.env,
      AGENTTALK_HOME: H,
      AGENTTALK_PORT: String(PORT),
      AGENTTALK_OLD_UI: '1',
      AGENTTALK_LOCAL_PEERS: 'python',
    },
    stdio: 'ignore',
  })
  try {
    for (let i = 0; i < 80; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/api/hello`)
        if (res.ok) break
      } catch { await nap(100) }
    }
    const tok = fs.readFileSync(path.join(H, 'owner.token'), 'utf8').trim()

    // GET / must serve ui-chat.html even when AGENTTALK_OLD_UI=1
    const uiRes = await fetch(`http://127.0.0.1:${PORT}/`)
    assert.equal(uiRes.status, 200)
    const html = await uiRes.text()
    assert.equal(html, fs.readFileSync(path.join(D, 'ui-chat.html'), 'utf8'))

    // Removed setup endpoints must return 404
    for (const [m, p] of [
      ['GET', '/api/setup/update'],
      ['POST', '/api/setup/update'],
      ['GET', '/api/setup/web'],
      ['POST', '/api/setup/pickle/passkey/start'],
    ]) {
      const r = await fetch(`http://127.0.0.1:${PORT}${p}`, {
        method: m,
        headers: { 'x-agenttalk': tok, 'content-type': 'application/json' },
        body: m === 'POST' ? '{}' : undefined,
      })
      assert.equal(r.status, 404, `expected 404 for ${m} ${p}, got ${r.status}`)
    }

    // PORT + 20 (old webguest port) must NOT be listening
    const canConnect = await new Promise((resolve) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: PORT + 20 })
      sock.once('connect', () => { sock.destroy(); resolve(true) })
      sock.once('error', () => resolve(false))
    })
    assert.equal(canConnect, false, `PORT+20 (${PORT + 20}) should not be listening`)
  } finally {
    s.kill()
    await nap(200)
    fs.rmSync(H, { recursive: true, force: true })
  }
})
