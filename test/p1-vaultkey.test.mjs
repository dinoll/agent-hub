// P1-1 regression tests: safe empty vault.key handling (backup + lock serialization + refusal option + multi-process race).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { ensureVaultKey, vaultKeyLockPath, vaultKeyPath } from '../keys.mjs'

const D = path.resolve(import.meta.dirname, '..')
const KEYS_URL = pathToFileURL(path.join(D, 'keys.mjs')).href

function listEmptyBackups(home) {
  return fs.readdirSync(home).filter((n) => /^vault\.key\.empty\..+\.bak$/.test(n))
}

function runConcurrentEnsure(home, count) {
  const readyDir = path.join(home, '.barrier-ready')
  const goFile = path.join(home, '.barrier-go')
  fs.mkdirSync(readyDir, { recursive: true })

  const workerScript = `
    import fs from 'node:fs'
    import path from 'node:path'
    import { ensureVaultKey } from ${JSON.stringify(KEYS_URL)}
    const home = process.argv[1]
    const idx = process.argv[2]
    const readyFile = path.join(home, '.barrier-ready', idx)
    const goFile = path.join(home, '.barrier-go')
    fs.writeFileSync(readyFile, '1')
    const arr = new Int32Array(new SharedArrayBuffer(4))
    while (!fs.existsSync(goFile)) Atomics.wait(arr, 0, 0, 2)
    const key = ensureVaultKey(home)
    process.stdout.write(key.toString('hex') + '\\n')
  `

  const procs = []
  const promises = []
  for (let i = 0; i < count; i++) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, home, String(i)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    procs.push(child)
    promises.push(new Promise((resolve, reject) => {
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d) => { stdout += String(d) })
      child.stderr.on('data', (d) => { stderr += String(d) })
      child.on('error', reject)
      child.on('close', (code) => resolve({ idx: i, code, stdout: stdout.trim(), stderr }))
    }))
  }

  return (async () => {
    const deadline = Date.now() + 10_000
    while (fs.readdirSync(readyDir).length < count) {
      if (Date.now() > deadline) {
        for (const p of procs) { try { p.kill('SIGKILL') } catch {} }
        throw new Error('barrier timeout waiting for worker processes')
      }
      await new Promise((r) => setTimeout(r, 10))
    }
    fs.writeFileSync(goFile, 'go')
    return Promise.all(promises)
  })()
}

test('P1-1: empty vault.key is backed up (0600) before locked regeneration and warns without leaking key', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p1-vk-backup-'))
  const origError = console.error
  const logs = []
  console.error = (...args) => logs.push(args.join(' '))
  try {
    const vf = vaultKeyPath(H)
    fs.writeFileSync(vf, '   \n', { mode: 0o600 })

    const key = ensureVaultKey(H)
    const diskHex = fs.readFileSync(vf, 'utf8').trim()
    assert.equal(key.length, 32)
    assert.equal(key.toString('hex'), diskHex)
    assert.equal(fs.statSync(vf).mode & 0o777, 0o600)

    const backups = listEmptyBackups(H)
    assert.equal(backups.length, 1, 'exactly one backup of empty vault.key must be created')
    const bakPath = path.join(H, backups[0])
    assert.equal(fs.statSync(bakPath).mode & 0o777, 0o600)
    assert.equal(fs.readFileSync(bakPath, 'utf8'), '   \n', 'backup must preserve original empty/whitespace bytes')

    assert.equal(logs.length, 1)
    assert.ok(logs[0].includes(backups[0]), 'warning must reference backup path')
    assert.ok(!logs[0].includes(diskHex), 'warning must never leak raw vault.key hex')
    assert.equal(fs.existsSync(vaultKeyLockPath(H)), false, 'lock file must be released')
  } finally {
    console.error = origError
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P1-1: allowEmptyRegenerate=false refuses empty vault.key without modifying disk or creating backups', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p1-vk-refuse-'))
  try {
    const vf = vaultKeyPath(H)
    fs.writeFileSync(vf, '', { mode: 0o600 })

    assert.throws(
      () => ensureVaultKey(H, { allowEmptyRegenerate: false }),
      (err) => err?.code === 'EVAULTKEYEMPTY',
    )
    assert.equal(fs.readFileSync(vf, 'utf8'), '', 'empty vault.key must remain untouched on refusal')
    assert.equal(listEmptyBackups(H).length, 0, 'no backup should be created on refusal')
    assert.equal(fs.existsSync(vaultKeyLockPath(H)), false, 'lock file must be released on error')
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P1-1: corrupt non-empty vault.key fails closed without backup or modification', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p1-vk-corrupt-'))
  try {
    const vf = vaultKeyPath(H)
    fs.writeFileSync(vf, 'not-a-valid-hex-key', { mode: 0o600 })

    assert.throws(() => ensureVaultKey(H), /손상/)
    assert.equal(fs.readFileSync(vf, 'utf8'), 'not-a-valid-hex-key')
    assert.equal(listEmptyBackups(H).length, 0)
    assert.equal(fs.existsSync(vaultKeyLockPath(H)), false)
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P1-1: concurrent multi-process race on 0-byte vault.key serializes to one backup and one identical key', { timeout: 30000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p1-vk-race-empty-'))
  try {
    const vf = vaultKeyPath(H)
    fs.writeFileSync(vf, '', { mode: 0o600 })

    const results = await runConcurrentEnsure(H, 6)
    for (const r of results) {
      assert.equal(r.code, 0, `worker ${r.idx} failed: ${r.stderr}`)
      assert.match(r.stdout, /^[0-9a-f]{64}$/)
    }

    const diskHex = fs.readFileSync(vf, 'utf8').trim()
    assert.match(diskHex, /^[0-9a-f]{64}$/)
    const uniqueKeys = new Set(results.map((r) => r.stdout))
    assert.equal(uniqueKeys.size, 1, 'all racing processes must observe the exact same regenerated key')
    assert.equal([...uniqueKeys][0], diskHex, 'returned key must match vault.key on disk')

    const backups = listEmptyBackups(H)
    assert.equal(backups.length, 1, 'only the lock winner should back up and regenerate the 0-byte key')
    assert.equal(fs.statSync(path.join(H, backups[0])).size, 0)

    const warned = results.filter((r) => r.stderr.trim().length > 0)
    assert.equal(warned.length, 1, 'exactly one process should emit the empty-key regeneration warning')
    assert.ok(!warned[0].stderr.includes(diskHex), 'stderr must never leak raw vault.key hex')
    assert.equal(fs.existsSync(vaultKeyLockPath(H)), false, 'lock file must be cleaned up')
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P1-1: concurrent multi-process race on missing vault.key initializes one identical key with zero warnings', { timeout: 30000 }, async () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p1-vk-race-init-'))
  try {
    const results = await runConcurrentEnsure(H, 6)
    for (const r of results) {
      assert.equal(r.code, 0, `worker ${r.idx} failed: ${r.stderr}`)
      assert.equal(r.stderr.trim(), '', `fresh init must not warn (worker ${r.idx})`)
    }

    const diskHex = fs.readFileSync(vaultKeyPath(H), 'utf8').trim()
    const uniqueKeys = new Set(results.map((r) => r.stdout))
    assert.equal(uniqueKeys.size, 1, 'all racing processes must receive the same initial vault key')
    assert.equal([...uniqueKeys][0], diskHex)
    assert.equal(listEmptyBackups(H).length, 0)
    assert.equal(fs.existsSync(vaultKeyLockPath(H)), false)
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})

test('P1-1: stale vault.key.lock from dead PID is reaped automatically', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-p1-vk-stale-'))
  try {
    const lockPath = vaultKeyLockPath(H)
    // PID 99999999 is not alive on Linux; stale lock should be reaped immediately.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, token: 'deadbeef', createdAt: Date.now() }) + '\n', { mode: 0o600 })

    const key = ensureVaultKey(H)
    assert.equal(key.length, 32)
    assert.equal(key.toString('hex'), fs.readFileSync(vaultKeyPath(H), 'utf8').trim())
    assert.equal(fs.existsSync(lockPath), false)
    assert.equal(fs.existsSync(`${lockPath}.reap`), false)
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})
