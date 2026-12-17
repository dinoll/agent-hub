// Key lifecycle (expiry metadata + rotation) and local at-rest encryption (AES-256-GCM) for agent-hub.
//
// Threat Model (honest scope):
//   - Local encryption (vault.key + AES-256-GCM) protects participant tokens stored in
//     rooms/*.json (people[].token) and plugin-seats-*.json (seat codes) against casual
//     plaintext exposure: reading/grepping transcripts, accidental backup/file sharing
//     without vault.key, or editor/log leaks.
//   - Because vault.key resides in the same AGENTTALK_HOME directory (~/.agenthub/vault.key,
//     mode 0600) alongside the encrypted files and server keys (owner.token, spectator.token,
//     plugin.token), it does NOT defend against a compromised root user or an attacker with
//     full local read access to ~/.agenthub.
//   - Key expiry (*.token.meta.json, default 90 days) and rapid rotation (`hub rotate`) limit
//     exposure windows by immediately invalidating old server keys and reissuing/re-encrypting
//     all participant tokens and MCP seat files.
//
// Security invariant:
//   - Never log, print, or include raw token values or vault.key bytes in errors, metadata,
//     or stdout/stderr. Only expose lengths and truncated SHA-256 fingerprints (`sha256:<16hex>`).

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const KEY_KINDS = ['owner', 'spectator', 'plugin']
export const TOKEN_HEX_RE = /^[0-9a-f]{48}$/
export const VAULT_HEX_RE = /^[0-9a-f]{64}$/
export const ENC_PREFIX = 'enc:v1:'
export const DEFAULT_TTL_DAYS = 90
const MS_PER_DAY = 24 * 60 * 60 * 1000

export function defaultTtlDays() {
  const raw = process.env.AGENTTALK_KEY_TTL_DAYS
  if (raw !== undefined && raw !== '') {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return n
  }
  return DEFAULT_TTL_DAYS
}

export function fingerprint(secret) {
  return crypto.createHash('sha256').update(String(secret || ''), 'utf8').digest('hex').slice(0, 16)
}

export function tokenPath(home, kind) {
  return path.join(home, `${kind}.token`)
}

export function metaPath(home, kind) {
  return path.join(home, `${kind}.token.meta.json`)
}

export function vaultKeyPath(home) {
  return path.join(home, 'vault.key')
}

export function vaultKeyLockPath(home) {
  return path.join(home, 'vault.key.lock')
}

function fsyncDir(dirPath) {
  let dirFd = -1
  try {
    dirFd = fs.openSync(dirPath, fs.constants.O_RDONLY)
    fs.fsyncSync(dirFd)
  } catch (e) {
    // Some filesystems/platforms (e.g. tmpfs/overlay/Windows) reject directory fsync.
    if (!['EINVAL', 'EPERM', 'EBADF', 'EISDIR', 'ENOSYS', 'EROFS'].includes(e?.code)) throw e
  } finally {
    if (dirFd >= 0) {
      try { fs.closeSync(dirFd) } catch {}
    }
  }
}

export function atomicWrite0600(filePath, content) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  let fd = -1
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)
    fs.fchmodSync(fd, 0o600)
    fs.writeFileSync(fd, content)
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = -1
    fs.renameSync(tmp, filePath)
  } catch (err) {
    if (fd >= 0) {
      try { fs.closeSync(fd) } catch {}
    }
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw err
  }
  // rename 이후 부모 디렉터리 fsync 실패는 경고로 격하한다(R3+R1 경계): 파일은 이미
  // 새 내용으로 반영된 뒤라, 여기서 실패로 처리하면 호출부가 "아직 안 씀"으로 보고
  // vault.key를 옛 키로 복원해 새 암호문 방 파일과 어긋나게 된다.
  try {
    fsyncDir(dir)
  } catch (e) {
    console.error(`[keys] 경고: 부모 디렉터리 fsync 실패(${dir}): ${e?.message || e} — 파일은 이미 기록됐습니다.`)
  }
}

export function makeMeta(kind, token, { now = Date.now(), ttlDays = defaultTtlDays() } = {}) {
  const ttl = Number.isFinite(Number(ttlDays)) && Number(ttlDays) > 0 ? Number(ttlDays) : DEFAULT_TTL_DAYS
  const issuedAt = Math.floor(now)
  const expiresAt = Math.floor(issuedAt + ttl * MS_PER_DAY)
  return {
    version: 1,
    kind,
    issuedAt,
    expiresAt,
    issuedAtIso: new Date(issuedAt).toISOString(),
    expiresAtIso: new Date(expiresAt).toISOString(),
    ttlDays: ttl,
    fingerprint: fingerprint(token),
  }
}

function readMetaFile(filePath) {
  const st = fs.statSync(filePath)
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  return { meta: raw, mtimeMs: st.mtimeMs }
}

/**
 * Ensure a server key (`owner` | `spectator` | `plugin`) and its sibling `.meta.json` exist.
 * - If the token file is missing or not valid 48-char lowercase hex, generates a fresh token + meta.
 * - If the token file is valid and `.meta.json` is missing (legacy upgrade), backfills `.meta.json`
 *   using the token file's mtime (clamped <= now) + default TTL.
 * - If `.meta.json` exists, loads it verbatim (even if expired or corrupt) so expired keys are
 *   never silently extended.
 */
export function ensureKey(home, kind, { ttlDays = defaultTtlDays(), now = Date.now() } = {}) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const tf = tokenPath(home, kind)
  const mf = metaPath(home, kind)
  let existing = ''
  try {
    existing = fs.readFileSync(tf, 'utf8').trim()
  } catch {}

  if (!TOKEN_HEX_RE.test(existing)) {
    const token = crypto.randomBytes(24).toString('hex')
    const meta = makeMeta(kind, token, { now, ttlDays })
    atomicWrite0600(tf, token)
    atomicWrite0600(mf, JSON.stringify(meta, null, 2) + '\n')
    const mtimeMs = fs.statSync(mf).mtimeMs
    return { kind, token, meta, mtimeMs, generated: true }
  }

  if (!fs.existsSync(mf)) {
    let issuedAt = now
    try {
      const st = fs.statSync(tf)
      if (Number.isFinite(st.mtimeMs) && st.mtimeMs > 0) issuedAt = Math.min(now, Math.floor(st.mtimeMs))
    } catch {}
    const meta = makeMeta(kind, existing, { now: issuedAt, ttlDays })
    atomicWrite0600(mf, JSON.stringify(meta, null, 2) + '\n')
    const mtimeMs = fs.statSync(mf).mtimeMs
    return { kind, token: existing, meta, mtimeMs, generated: false, backfilled: true }
  }

  try {
    const { meta, mtimeMs } = readMetaFile(mf)
    return { kind, token: existing, meta, mtimeMs, generated: false }
  } catch {
    return { kind, token: existing, meta: { invalid: true, expiresAt: 0 }, mtimeMs: -1, generated: false }
  }
}

export function loadAllKeys(home, opts = {}) {
  return {
    owner: ensureKey(home, 'owner', opts),
    spectator: ensureKey(home, 'spectator', opts),
    plugin: ensureKey(home, 'plugin', opts),
  }
}

/**
 * Re-reads `.meta.json` if its mtime changed on disk (e.g., admin or test updated expiry).
 * Fails closed (returns invalid/expired meta) if `.meta.json` was removed or corrupted.
 */
export function refreshKeyMeta(home, entry) {
  const mf = metaPath(home, entry.kind)
  try {
    const st = fs.statSync(mf)
    if (st.mtimeMs !== entry.mtimeMs) {
      entry.meta = JSON.parse(fs.readFileSync(mf, 'utf8'))
      entry.mtimeMs = st.mtimeMs
    }
  } catch {
    entry.meta = { invalid: true, expiresAt: 0 }
    entry.mtimeMs = -1
  }
  return entry.meta
}

/**
 * Returns true if the key metadata is missing, malformed, fingerprint-mismatched, or past expiresAt.
 */
export function isKeyExpired(meta, token, now = Date.now()) {
  if (!meta || typeof meta !== 'object' || meta.invalid) return true
  if (typeof meta.expiresAt !== 'number' || !Number.isFinite(meta.expiresAt)) return true
  if (meta.fingerprint && token && meta.fingerprint !== fingerprint(token)) return true
  return now >= meta.expiresAt
}

export function writeRotatedKey(home, kind, { ttlDays = defaultTtlDays(), now = Date.now() } = {}) {
  const tf = tokenPath(home, kind)
  const mf = metaPath(home, kind)
  let oldToken = ''
  try {
    oldToken = fs.readFileSync(tf, 'utf8').trim()
  } catch {}
  const oldFp = TOKEN_HEX_RE.test(oldToken) ? fingerprint(oldToken) : null
  const token = crypto.randomBytes(24).toString('hex')
  const meta = makeMeta(kind, token, { now, ttlDays })
  atomicWrite0600(tf, token)
  atomicWrite0600(mf, JSON.stringify(meta, null, 2) + '\n')
  return {
    kind,
    token,
    oldToken: TOKEN_HEX_RE.test(oldToken) ? oldToken : null,
    oldFingerprint: oldFp,
    newFingerprint: meta.fingerprint,
    length: token.length,
    meta,
  }
}

// ---- Local At-Rest Encryption (AES-256-GCM via ~/.agenthub/vault.key) ----

const VAULT_SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4))
const vaultSleepSync = (ms) => { if (ms > 0) Atomics.wait(VAULT_SLEEP_ARR, 0, 0, Math.ceil(ms)) }
const VAULT_LOCK_DEFAULTS = Object.freeze({ timeoutMs: 10_000, staleMs: 15_000, liveStaleMs: 60_000, retryMinMs: 5, retryMaxMs: 50 })
const VAULT_REAP_LIVE_MS = 15_000

function vaultPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try { process.kill(pid, 0) } catch (e) { return e?.code === 'EPERM' }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const rp = stat.lastIndexOf(')')
    if (rp >= 0 && stat.slice(rp + 2, rp + 3) === 'Z') return false
  } catch {}
  return true
}

function inspectVaultLock(lockPath, staleMs, liveStaleMs = staleMs) {
  let st
  try { st = fs.lstatSync(lockPath) } catch (e) { if (e?.code === 'ENOENT') return { exists: false }; throw e }
  let meta = null
  try { const raw = fs.readFileSync(lockPath, 'utf8').trim(); if (raw) meta = JSON.parse(raw) } catch {}
  const token = typeof meta?.token === 'string' ? meta.token : null
  const age = Date.now() - st.mtimeMs
  const hasPid = !!meta && Number.isInteger(meta.pid)
  const stale = hasPid ? (!vaultPidAlive(meta.pid) || age >= liveStaleMs) : age >= staleMs
  return { exists: true, stale, st, token }
}

function unlinkVaultLockIfOwned(p, st, token) {
  try {
    const cur = inspectVaultLock(p, Infinity, Infinity)
    if (cur.exists && cur.token === token && cur.st.ino === st.ino && cur.st.dev === st.dev) fs.unlinkSync(p)
  } catch {}
}

function reapStaleVaultLock(lockPath, seen, staleMs, liveStaleMs) {
  const reapPath = `${lockPath}.reap`
  const reapToken = crypto.randomBytes(8).toString('hex')
  let fd
  try {
    fd = fs.openSync(reapPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
  } catch (e) {
    if (e?.code !== 'EEXIST') throw e
    const r = inspectVaultLock(reapPath, staleMs, VAULT_REAP_LIVE_MS)
    if (r.stale) {
      try {
        const again = fs.lstatSync(reapPath)
        if (again.ino === r.st.ino && again.dev === r.st.dev) fs.unlinkSync(reapPath)
      } catch {}
    }
    return false
  }
  let mine = null
  try {
    mine = fs.fstatSync(fd)
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, token: reapToken, createdAt: Date.now() }) + '\n')
    const cur = inspectVaultLock(lockPath, staleMs, liveStaleMs)
    if (cur.exists && cur.stale && cur.st.ino === seen.st.ino && cur.st.dev === seen.st.dev && cur.token === seen.token) {
      try { fs.unlinkSync(lockPath); return true } catch (e) { if (e?.code === 'ENOENT') return false; throw e }
    }
    return false
  } finally {
    try { fs.closeSync(fd) } catch {}
    if (mine) unlinkVaultLockIfOwned(reapPath, mine, reapToken)
  }
}

export function withVaultKeyLock(home, fn, opts = {}) {
  const o = { ...VAULT_LOCK_DEFAULTS, ...opts }
  const lockPath = vaultKeyLockPath(home)
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + o.timeoutMs
  const token = crypto.randomBytes(8).toString('hex')
  let attempt = 0
  let release = null
  for (;;) {
    let fd = -1
    try {
      fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
      const st = fs.fstatSync(fd)
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }) + '\n')
      fs.closeSync(fd); fd = -1
      release = () => unlinkVaultLockIfOwned(lockPath, st, token)
      break
    } catch (e) {
      if (fd >= 0) { try { fs.closeSync(fd) } catch {}; try { fs.unlinkSync(lockPath) } catch {} }
      if (e?.code !== 'EEXIST') throw e
    }
    const info = inspectVaultLock(lockPath, o.staleMs, o.liveStaleMs)
    if (!info.exists) continue
    if (info.stale && reapStaleVaultLock(lockPath, info, o.staleMs, o.liveStaleMs)) continue
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw Object.assign(new Error(`vault.key 락 획득 시간 초과 (${lockPath})`), { code: 'ELOCKTIMEOUT' })
    const base = Math.min(o.retryMaxMs, o.retryMinMs * 1.5 ** Math.min(attempt++, 8))
    vaultSleepSync(Math.min(remaining, Math.floor(base) + Math.floor(Math.random() * o.retryMinMs)))
  }
  try {
    return fn()
  } finally {
    release()
  }
}

function readVaultKeyState(vf) {
  let buf
  try {
    buf = fs.readFileSync(vf)
  } catch (e) {
    if (e?.code === 'ENOENT') return { state: 'missing' }
    throw e
  }
  const trimmed = buf.toString('utf8').trim()
  if (VAULT_HEX_RE.test(trimmed)) return { state: 'valid', key: Buffer.from(trimmed, 'hex') }
  if (trimmed.length === 0) return { state: 'empty', rawBuf: buf }
  return { state: 'corrupt' }
}

/**
 * Ensures the 32-byte (64 lowercase hex) local vault key exists with mode 0600.
 * - Fast path: if a valid 64-hex key is already on disk, returns it immediately without locking.
 * - Missing or empty (0-byte / whitespace-only) vault.key is serialized under `vault.key.lock`
 *   so concurrent processes never race or diverge on different keys.
 * - Empty vault.key: if `allowEmptyRegenerate === false`, refuses with `EVAULTKEYEMPTY` without
 *   modifying disk; otherwise backs up the empty file (`vault.key.empty.*.bak`, 0600), atomically
 *   writes a fresh key, and logs a secret-free warning to stderr.
 * - Non-empty malformed vault.key always fails closed.
 */
export function ensureVaultKey(home, opts = {}) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const vf = vaultKeyPath(home)
  const initial = readVaultKeyState(vf)
  if (initial.state === 'valid') return initial.key
  if (initial.state === 'corrupt') {
    throw new Error('vault.key 형식이 손상되었습니다 (64자 hex 필요)')
  }

  return withVaultKeyLock(home, () => {
    const cur = readVaultKeyState(vf)
    if (cur.state === 'valid') return cur.key
    if (cur.state === 'corrupt') {
      throw new Error('vault.key 형식이 손상되었습니다 (64자 hex 필요)')
    }
    if (cur.state === 'empty') {
      if (opts.allowEmptyRegenerate === false) {
        throw Object.assign(
          new Error(`빈(0바이트) vault.key가 감지되어 재생성을 거부했습니다 (${vf}). 명시적 재생성 또는 백업 복구가 필요합니다.`),
          { code: 'EVAULTKEYEMPTY' },
        )
      }
      const backupPath = path.join(
        home,
        `vault.key.empty.${Date.now()}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.bak`,
      )
      atomicWrite0600(backupPath, cur.rawBuf)
      const hex = crypto.randomBytes(32).toString('hex')
      atomicWrite0600(vf, hex)
      console.error(
        `[vault] 경고: 빈(0바이트) vault.key를 백업(${backupPath}) 후 새 키로 재생성했습니다 (${vf}). 기존 암호화된 토큰을 복호화하지 못할 수 있습니다.`,
      )
      return Buffer.from(hex, 'hex')
    }
    const hex = crypto.randomBytes(32).toString('hex')
    atomicWrite0600(vf, hex)
    return Buffer.from(hex, 'hex')
  }, opts.lockOpts)
}

const VAULT_BACKUP_RE = /^vault\.key\.(?:empty\.)?(\d+)\.\d+\.[0-9a-f]+\.bak$/
const CORRUPT_SEAT_BACKUP_RE = /^plugin-seats-([a-z0-9_-]+)\.json\.corrupt\.(\d+)\.\d+\.[0-9a-f]+$/

export function pruneVaultBackups(home, { maxKeep = 5, maxAgeMs = 30 * 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
  let entries
  try {
    entries = fs.readdirSync(home)
  } catch {
    return 0
  }
  const backups = []
  for (const name of entries) {
    const m = VAULT_BACKUP_RE.exec(name)
    if (!m) continue
    const ts = Number(m[1])
    backups.push({ name, path: path.join(home, name), ts: Number.isFinite(ts) ? ts : 0 })
  }
  // Sort newest first
  backups.sort((a, b) => b.ts - a.ts || b.name.localeCompare(a.name))
  let removed = 0
  for (let i = 0; i < backups.length; i++) {
    const b = backups[i]
    const tooMany = maxKeep >= 0 && i >= maxKeep
    const tooOld = maxAgeMs >= 0 && b.ts > 0 && now - b.ts > maxAgeMs
    if (tooMany || tooOld) {
      try {
        fs.rmSync(b.path, { force: true })
        removed++
      } catch {}
    }
  }
  return removed
}

/**
 * `.corrupt.*` 좌석 백업을 하니스별로 보관 개수·보관 기한으로 정리한다(P3).
 * vault.key 백업과 같은 기본값(5개·30일)을 쓴다 — 정리하지 않는 정책이 아니라 같은 기준으로 정리한다.
 */
export function pruneCorruptSeatBackups(home, { maxKeep = 5, maxAgeMs = 30 * 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
  let entries
  try {
    entries = fs.readdirSync(home)
  } catch {
    return 0
  }
  const byHarness = new Map()
  for (const name of entries) {
    const m = CORRUPT_SEAT_BACKUP_RE.exec(name)
    if (!m) continue
    const ts = Number(m[2])
    const list = byHarness.get(m[1]) ?? []
    list.push({ name, path: path.join(home, name), ts: Number.isFinite(ts) ? ts : 0 })
    byHarness.set(m[1], list)
  }
  let removed = 0
  for (const list of byHarness.values()) {
    list.sort((a, b) => b.ts - a.ts || b.name.localeCompare(a.name))
    for (let i = 0; i < list.length; i++) {
      const b = list[i]
      const tooMany = maxKeep >= 0 && i >= maxKeep
      const tooOld = maxAgeMs >= 0 && b.ts > 0 && now - b.ts > maxAgeMs
      if (tooMany || tooOld) {
        try {
          fs.rmSync(b.path, { force: true })
          removed++
        } catch {}
      }
    }
  }
  return removed
}

export function rotateVaultKey(home, opts = {}) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const vf = vaultKeyPath(home)
  return withVaultKeyLock(home, () => {
    const hex = crypto.randomBytes(32).toString('hex')
    const tmp = `${vf}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    let backupPath = null
    let oldKey = null
    let fd = -1
    try {
      fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)
      fs.fchmodSync(fd, 0o600)
      fs.writeFileSync(fd, hex)
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = -1
      if (fs.existsSync(vf)) {
        const oldBuf = fs.readFileSync(vf)
        const oldTrimmed = oldBuf.toString('utf8').trim()
        if (VAULT_HEX_RE.test(oldTrimmed)) oldKey = Buffer.from(oldTrimmed, 'hex')
        const candidate = path.join(
          home,
          `vault.key.${Date.now()}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.bak`,
        )
        atomicWrite0600(candidate, oldBuf)
        // 백업 쓰기 성공 후에만 backupPath를 부착한다(P4): 쓰기 자체가 실패했는데
        // 경로를 달면 호출부가 존재하지 않는 백업을 가리키게 된다.
        backupPath = candidate
      }
      opts._beforeRename?.({ tmp, vf, backupPath })
      fs.renameSync(tmp, vf)
      // rename 이후 fsyncDir 실패는 경고로 격하한다(P5): 새 vault.key는 이미 디스크에
      // 반영됐고, 실패로 보고하면 방·좌석이 옛 키 암호문인 채 "회전 실패"가 되어 수동 복원이 필요해진다.
      try {
        fsyncDir(home)
      } catch (e) {
        console.error(`[keys] 경고: vault.key 기록 후 부모 디렉터리 fsync 실패(${home}): ${e?.message || e} — 새 vault.key는 이미 기록됐습니다.`)
      }
    } catch (err) {
      if (fd >= 0) {
        try { fs.closeSync(fd) } catch {}
      }
      try { fs.rmSync(tmp, { force: true }) } catch {}
      if (backupPath && err && typeof err === 'object') {
        err.backupPath = backupPath
      }
      throw err
    }
    const key = Buffer.from(hex, 'hex')
    return opts?.withMeta ? { key, backupPath, oldKey } : key
  })
}

export const isEncrypted = (val) => typeof val === 'string' && val.startsWith(ENC_PREFIX)
export const roomTokenAad = (roomId, personId) => `room:${roomId}:${personId}`
export const seatCodeAad = (roomId, personName) => `seat:${roomId}:${personName}`

export function encryptSecret(plaintext, keyBuf, aad = '') {
  if (!Buffer.isBuffer(keyBuf) || keyBuf.length !== 32) throw new Error('Invalid AES-256-GCM key')
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv)
  if (aad) cipher.setAAD(Buffer.from(String(aad), 'utf8'))
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${ENC_PREFIX}${iv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`
}

export function decryptSecret(value, keyBuf, aad = '') {
  if (!isEncrypted(value)) throw new Error('Not an enc:v1 ciphertext')
  if (!Buffer.isBuffer(keyBuf) || keyBuf.length !== 32) throw new Error('Invalid AES-256-GCM key')
  const parts = value.slice(ENC_PREFIX.length).split('.')
  if (parts.length !== 3) throw new Error('Malformed enc:v1 payload')
  const iv = Buffer.from(parts[0], 'base64url')
  const tag = Buffer.from(parts[1], 'base64url')
  const ct = Buffer.from(parts[2], 'base64url')
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Invalid GCM IV or auth tag length')
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv)
  if (aad) decipher.setAAD(Buffer.from(String(aad), 'utf8'))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
}

export function decryptMaybeLegacy(value, keyBuf, aad = '') {
  if (isEncrypted(value)) return { value: decryptSecret(value, keyBuf, aad), wasLegacy: false }
  return { value: String(value), wasLegacy: true }
}

// ---- Encrypted Seat File Helpers (plugin-seats-<harness>.json) ----

export function readEncryptedSeats(home, filePath, keyBuf = null) {
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return {}
  }
  if (!raw || typeof raw !== 'object') return {}
  const k = keyBuf || ensureVaultKey(home)
  const out = {}
  for (const [roomId, map] of Object.entries(raw)) {
    if (!map || typeof map !== 'object') continue
    for (const [personName, val] of Object.entries(map)) {
      if (typeof val !== 'string' || !val) continue
      try {
        const dec = decryptMaybeLegacy(val, k, seatCodeAad(roomId, personName))
        ;(out[roomId] ??= {})[personName] = dec.value
      } catch {
        // Corrupt or mismatched seat ciphertext: ignore entry so caller treats seat as absent.
      }
    }
  }
  return out
}

export function writeEncryptedSeats(home, filePath, plainSeats, keyBuf = null) {
  const k = keyBuf || ensureVaultKey(home)
  const enc = {}
  for (const [roomId, map] of Object.entries(plainSeats || {})) {
    // P2: 방 단위 비객체 값(문자열·숫자·null·배열)은 원본 그대로 보존한다(P0 readSeatsPreservingRaw와 일치).
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      if (enc[roomId] === undefined) enc[roomId] = map
      continue
    }
    for (const [personName, code] of Object.entries(map)) {
      // P2: 항목 단위 비문자열·빈 값도 원본 그대로 보존한다(복호화 시도 없이).
      if (typeof code !== 'string' || !code.length) {
        if (enc[roomId]?.[personName] === undefined) {
          ;(enc[roomId] ??= {})[personName] = code
        }
        continue
      }
      ;(enc[roomId] ??= {})[personName] = encryptSecret(code, k, seatCodeAad(roomId, personName))
    }
  }
  atomicWrite0600(filePath, JSON.stringify(enc))
}

/**
 * Encrypts any legacy plaintext entries in existing plugin-seats-*.json files under `home`.
 */
export function migrateLegacySeats(home, keyBuf = null) {
  const k = keyBuf || ensureVaultKey(home)
  let migratedFiles = 0
  let entries
  try {
    entries = fs.readdirSync(home)
  } catch {
    return 0
  }
  for (const name of entries) {
    if (!/^plugin-seats-[a-z0-9_-]+\.json$/.test(name)) continue
    const fp = path.join(home, name)
    let raw
    try {
      raw = JSON.parse(fs.readFileSync(fp, 'utf8'))
    } catch {
      continue
    }
    let hasLegacy = false
    for (const map of Object.values(raw || {})) {
      if (!map || typeof map !== 'object') continue
      for (const val of Object.values(map)) {
        if (typeof val === 'string' && val && !isEncrypted(val)) {
          hasLegacy = true
          break
        }
      }
      if (hasLegacy) break
    }
    if (hasLegacy) {
      const plain = readEncryptedSeats(home, fp, k)
      writeEncryptedSeats(home, fp, plain, k)
      migratedFiles++
    }
  }
  return migratedFiles
}

// ---- Participant Token Reissue & Seat Sync ----

/**
 * Reissues fresh 32-hex participant tokens for every participant in every room JSON under
 * `home/rooms/*.json`, encrypts them with AES-256-GCM, and synchronizes + encrypts all
 * `home/plugin-seats-*.json` files for active `machine === 'tool'` participants.
 *
 * Preserves all room data (messages, metadata, people names/ids/states/seen/etc.).
 */
export function preparseRooms(home) {
  const roomsDir = path.join(home, 'rooms')
  if (!fs.existsSync(roomsDir)) return []
  const parsed = []
  for (const f of fs.readdirSync(roomsDir).sort()) {
    if (!f.endsWith('.json')) continue
    const rf = path.join(roomsDir, f)
    let data
    try {
      data = JSON.parse(fs.readFileSync(rf, 'utf8'))
    } catch (err) {
      throw new Error(`방 JSON 파싱 실패 (${rf}): ${err?.message || err}`, { cause: err })
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(`방 JSON 형식 오류 (${rf}): 최상위 객체가 필요합니다`)
    }
    if (typeof data.id !== 'string' || !data.id) {
      throw new Error(`방 JSON 형식 오류 (${rf}): 문자열 id가 필요합니다`)
    }
    if (data.people !== undefined && !Array.isArray(data.people)) {
      throw new Error(`방 JSON 형식 오류 (${rf}): people은 배열이어야 합니다`)
    }
    for (const p of data.people || []) {
      if (!p || typeof p !== 'object' || Array.isArray(p)) {
        throw new Error(`방 JSON 형식 오류 (${rf}): people 항목은 객체여야 합니다`)
      }
      if (typeof p.id !== 'string' || !p.id) {
        throw new Error(`방 JSON 형식 오류 (${rf}): 참가자 id는 문자열이어야 합니다`)
      }
    }
    parsed.push({ file: f, path: rf, data })
  }
  return parsed
}

export function rotateParticipantsAndSeats(home, port, keyBuf = null, opts = {}) {
  const rooms = opts.preParsedRooms ?? preparseRooms(home)
  const k = keyBuf || ensureVaultKey(home)
  const fallbackKey = opts.oldVaultKey || null
  const roomsDir = path.join(home, 'rooms')
  fs.mkdirSync(roomsDir, { recursive: true, mode: 0o700 })

  // Map `${roomId}\0${personName}` -> { roomId, name, harness, code }
  const activeToolSeats = new Map()
  const pendingRoomWrites = []
  let roomsRotated = 0
  let participantsRotated = 0

  for (const { path: rf, data: r } of rooms) {
    if (!r || !Array.isArray(r.people)) continue
    for (const p of r.people) {
      const newPlain = crypto.randomBytes(16).toString('hex')
      if (p.machine === 'tool' && p.state !== 'left') {
        const harness = String(p.harness || 'tool').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'tool'
        activeToolSeats.set(`${r.id}\0${p.name}`, {
          roomId: r.id,
          name: p.name,
          harness,
          code: `${port}.${r.id}.${newPlain}`,
        })
      }
      p.token = encryptSecret(newPlain, k, roomTokenAad(r.id, p.id))
      participantsRotated++
    }
    pendingRoomWrites.push({ path: rf, content: JSON.stringify(r) })
  }

  // Collect all harnesses and prepare seat reads/backups BEFORE mutating any room or seat file (nit4).
  const harnesses = new Set()
  for (const name of fs.readdirSync(home)) {
    const m = /^plugin-seats-([a-z0-9_-]+)\.json$/.exec(name)
    if (m) harnesses.add(m[1])
  }
  for (const entry of activeToolSeats.values()) {
    if (entry.harness) harnesses.add(entry.harness)
  }

  const pendingSeatWrites = []
  for (const harness of [...harnesses].sort()) {
    const sf = path.join(home, `plugin-seats-${harness}.json`)
    const existing = {}
    // P2: 방 단위 비객체·항목 단위 비문자열 값도 원본 그대로 보존한다(P0 readSeatsPreservingRaw의 rawEntries와 일치).
    const rawPreserved = {}
    if (fs.existsSync(sf)) {
      const rawBuf = fs.readFileSync(sf)
      const trimmed = rawBuf.toString('utf8').trim()
      if (trimmed.length > 0) {
        let isCorrupt = false
        let parsed = null
        try {
          parsed = JSON.parse(trimmed)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) isCorrupt = true
        } catch {
          isCorrupt = true
        }
        let undecryptableCount = 0
        let anomalyCount = 0
        if (!isCorrupt) {
          for (const [roomId, map] of Object.entries(parsed)) {
            if (!map || typeof map !== 'object' || Array.isArray(map)) {
              rawPreserved[roomId] = map
              anomalyCount++
              continue
            }
            for (const [personName, val] of Object.entries(map)) {
              if (typeof val !== 'string' || !val) {
                ;(rawPreserved[roomId] ??= {})[personName] = val
                anomalyCount++
                continue
              }
              const aad = seatCodeAad(roomId, personName)
              let decrypted = null
              try {
                decrypted = decryptMaybeLegacy(val, k, aad).value
              } catch {
                if (fallbackKey) {
                  try {
                    decrypted = decryptMaybeLegacy(val, fallbackKey, aad).value
                  } catch {}
                }
              }
              if (decrypted !== null) {
                ;(existing[roomId] ??= {})[personName] = decrypted
              } else {
                undecryptableCount++
              }
            }
          }
        }
        if (isCorrupt || undecryptableCount > 0 || anomalyCount > 0) {
          const backupPath = `${sf}.corrupt.${Date.now()}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
          atomicWrite0600(backupPath, rawBuf)
          const reasons = []
          if (isCorrupt) reasons.push('손상된 좌석 파일')
          if (undecryptableCount > 0) reasons.push(`복호화 불가 항목 ${undecryptableCount}건이 있는 좌석 파일`)
          if (anomalyCount > 0) reasons.push(`비정상 항목 ${anomalyCount}건이 있는 좌석 파일`)
          console.error(`[seats] 경고: ${reasons.join('·')}(${sf})을 백업(${backupPath}) 후 새 파일로 기록합니다.`)
        }
      }
    }

    const next = {}
    // Keep & refresh any previously tracked seat that is still active in that room
    for (const [roomId, map] of Object.entries(existing)) {
      for (const personName of Object.keys(map)) {
        const active = activeToolSeats.get(`${roomId}\0${personName}`)
        if (active) {
          ;(next[roomId] ??= {})[personName] = active.code
        }
      }
    }

    // Ensure every active tool participant for this harness has an up-to-date seat entry
    for (const entry of activeToolSeats.values()) {
      if (entry.harness === harness) {
        ;(next[entry.roomId] ??= {})[entry.name] = entry.code
      }
    }

    // P2: 비정상 원본 값은 새 유효 코드로 덮이지 않는 한 그대로 되쓴다(활성 좌석이 우선한다).
    for (const [roomId, val] of Object.entries(rawPreserved)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) {
        if (next[roomId] === undefined) next[roomId] = val
        continue
      }
      for (const [personName, rawVal] of Object.entries(val)) {
        if (next[roomId]?.[personName] === undefined) {
          ;(next[roomId] ??= {})[personName] = rawVal
        }
      }
    }
    pendingSeatWrites.push({ harness, sf, next })
  }

  for (const w of pendingRoomWrites) {
    opts.onBeforeWrite?.()
    atomicWrite0600(w.path, w.content)
    opts.onAfterWrite?.()
    roomsRotated++
  }

  const syncedSeatFiles = []
  let totalSeatsSynced = 0
  for (const { harness, sf, next } of pendingSeatWrites) {
    opts.onBeforeWrite?.()
    writeEncryptedSeats(home, sf, next, k)
    opts.onAfterWrite?.()
    // P2: 방 단위 비객체 보존 값은 좌석 개수로 세지 않는다.
    const count = Object.values(next).reduce((acc, m) => acc + (m && typeof m === 'object' && !Array.isArray(m) ? Object.keys(m).length : 0), 0)
    totalSeatsSynced += count
    syncedSeatFiles.push({ file: path.basename(sf), harness, seats: count })
  }

  return {
    roomsRotated,
    participantsRotated,
    totalSeatsSynced,
    syncedSeatFiles,
  }
}

/**
 * Returns safe, secret-free key and vault status for `hub keys`.
 */
export function inspectKeyStatus(home, now = Date.now()) {
  const keys = {}
  for (const kind of KEY_KINDS) {
    const tf = tokenPath(home, kind)
    const mf = metaPath(home, kind)
    let tok = ''
    try {
      tok = fs.readFileSync(tf, 'utf8').trim()
    } catch {}
    const present = TOKEN_HEX_RE.test(tok)
    let meta = null
    try {
      meta = JSON.parse(fs.readFileSync(mf, 'utf8'))
    } catch {}
    const expired = !present || isKeyExpired(meta, tok, now)
    const daysLeft = meta && typeof meta.expiresAt === 'number' ? Number(((meta.expiresAt - now) / MS_PER_DAY).toFixed(2)) : null
    keys[kind] = {
      present,
      length: tok.length,
      fingerprint: present ? `sha256:${fingerprint(tok)}` : null,
      issuedAt: meta?.issuedAtIso || (meta?.issuedAt ? new Date(meta.issuedAt).toISOString() : null),
      expiresAt: meta?.expiresAtIso || (meta?.expiresAt ? new Date(meta.expiresAt).toISOString() : null),
      ttlDays: meta?.ttlDays ?? null,
      daysLeft,
      expired,
    }
  }
  const vf = vaultKeyPath(home)
  let vault = { present: false, bytes: 0, fingerprint: null }
  try {
    const raw = fs.readFileSync(vf, 'utf8').trim()
    if (VAULT_HEX_RE.test(raw)) {
      vault = { present: true, bytes: 32, fingerprint: `sha256:${fingerprint(raw)}` }
    }
  } catch {}
  return { keys, vault }
}
