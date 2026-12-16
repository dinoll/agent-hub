// 좌석 파일(plugin-seats-*.json)·회전 공용 배타적 락 (P0-3/P0-5).
// workflow.mjs의 예산 원장 락과 같은 패턴: O_CREAT|O_EXCL 락파일 + 재시도(지터) + stale 회수(죽은 PID 또는 만료).
// 동기 API(acquireLock·keepSeat: CLI·회전용)와 비동기 API(acquireLockAsync·keepSeatAsync: mcp.mjs용)를 함께 둔다. 비밀값은 다루지 않는다 — 락파일에는 pid·토큰·시각만 쓴다.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicWrite0600, decryptMaybeLegacy, encryptSecret, ensureVaultKey, readEncryptedSeats, seatCodeAad } from './keys.mjs'

const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4))
const sleepSync = (ms) => { if (ms > 0) Atomics.wait(SLEEP_ARR, 0, 0, Math.ceil(ms)) }

// staleMs: 내용이 없거나 못 읽는 락(만들다 죽은 락)의 만료 시간.
// liveStaleMs: 주인 PID가 *살아 있는* 락을 만료로 보는 상한. rotate.lock의 10분과 같게 통일한다 —
//   회전이 좌석 락을 쥔 채 15초를 넘겨도(방이 많거나 I/O가 느릴 때) 살아있는 회전의 락을 keepSeat 대기자가 회수하지 못하게 한다.
//   죽은 PID는 시간과 무관하게 즉시 stale이다. 이 상한은 PID 재사용(죽은 락 PID를 다른 프로세스가 물려받음)의 최후 안전망일 뿐이다.
export const LIVE_HOLDER_MAX_MS = 10 * 60_000
export const LOCK_DEFAULTS = Object.freeze({ timeoutMs: 10_000, staleMs: 15_000, liveStaleMs: LIVE_HOLDER_MAX_MS, retryMinMs: 5, retryMaxMs: 50 })
// .reap은 회수 몇 번의 fs 호출만 하는 짧은 임계구역이라 살아있는 주인이라도 이 시간을 넘기면 멈춘 것으로 본다.
const REAP_LIVE_MS = 15_000

export const seatsLockPath = (home) => path.join(home, 'plugin-seats.lock')
export const rotateLockPath = (home) => path.join(home, 'rotate.lock')
export const rotateEpochPath = (home) => path.join(home, 'rotate.epoch')

/** 회전 세대(epoch)를 읽는다. 없으면 0. (N2: stale keepSeat가 회전 후 새 좌석 코드를 덮어쓰지 않게 비교용) */
export function readRotationEpoch(home) {
  try {
    const n = Number(fs.readFileSync(rotateEpochPath(home), 'utf8').trim())
    return Number.isSafeInteger(n) && n >= 0 ? n : 0
  } catch {
    return 0
  }
}

/** 회전 세대(epoch)를 1 증가시켜 원자적으로 기록한다. 반드시 seatsLock 안에서 호출한다. */
export function bumpRotationEpoch(home) {
  const next = readRotationEpoch(home) + 1
  atomicWrite0600(rotateEpochPath(home), `${next}\n`)
  return next
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try { process.kill(pid, 0) } catch (e) { return e?.code === 'EPERM' }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const rp = stat.lastIndexOf(')')
    if (rp >= 0 && stat.slice(rp + 2, rp + 3) === 'Z') return false
  } catch {}
  return true
}

function inspect(lockPath, staleMs, liveStaleMs = staleMs) {
  let st
  try { st = fs.lstatSync(lockPath) } catch (e) { if (e?.code === 'ENOENT') return { exists: false }; throw e }
  let meta = null
  try { const raw = fs.readFileSync(lockPath, 'utf8').trim(); if (raw) meta = JSON.parse(raw) } catch {}
  const token = typeof meta?.token === 'string' ? meta.token : null
  const age = Date.now() - st.mtimeMs
  const hasPid = !!meta && Number.isInteger(meta.pid)
  const stale = hasPid ? (!pidAlive(meta.pid) || age >= liveStaleMs) : age >= staleMs
  return { exists: true, stale, st, token }
}

// 내가 만든 파일(ino·dev·token 일치)일 때만 지운다. 남의 파일이면 건드리지 않는다.
function unlinkIfOwned(p, st, token) {
  try {
    const cur = inspect(p, Infinity)
    if (cur.exists && cur.token === token && cur.st.ino === st.ino && cur.st.dev === st.dev) fs.unlinkSync(p)
  } catch {}
}

// stale 락 회수. 회수 중 경합은 별도 `.reap` O_EXCL 파일로 직렬화하고, 회수 직전에 같은 락(ino+token)인지 재확인한다.
// `.reap`에는 소유 토큰을 써서 finally에서 내가 만든 .reap만 지운다(지연된 reaper가 남의 활성 .reap을 지우지 않게).
// hooks.afterReapAcquired는 테스트 전용(지연된 reaper 시뮬레이션).
export function reapStaleLock(lockPath, seen, staleMs, hooks = {}) {
  const reapPath = `${lockPath}.reap`
  const reapToken = crypto.randomBytes(8).toString('hex')
  let fd
  try { fd = fs.openSync(reapPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600) }
  catch (e) {
    if (e?.code !== 'EEXIST') throw e
    // 주인이 죽었거나(r.stale: 죽은 PID) 오래된 .reap 고아 정리. 지우기 직전에 같은 파일(ino)인지 한 번 더 확인한다.
    const r = inspect(reapPath, staleMs, REAP_LIVE_MS)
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
    hooks.afterReapAcquired?.(reapPath)
    const cur = inspect(lockPath, staleMs)
    if (cur.exists && cur.stale && cur.st.ino === seen.st.ino && cur.st.dev === seen.st.dev && cur.token === seen.token) {
      try { fs.unlinkSync(lockPath); return true } catch (e) { if (e?.code === 'ENOENT') return false; throw e }
    }
    return false
  } finally {
    try { fs.closeSync(fd) } catch {}
    if (mine) unlinkIfOwned(reapPath, mine, reapToken)
  }
}

// 락 한 번 시도. 잡으면 { release }, 못 잡았고 기다려야 하면 { wait: true }, 기한 초과면 throw. (동기·비동기 획득 공용)
function attemptLock(lockPath, o, token, deadline, attempt) {
  let fd = -1
  try {
    fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
    const st = fs.fstatSync(fd)
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }) + '\n')
    fs.closeSync(fd); fd = -1
    return { release: () => unlinkIfOwned(lockPath, st, token) }   // 내 락일 때만 해제(stale 회수로 남의 락이 된 경우 건드리지 않음; inspect 오류도 삼킴)
  } catch (e) {
    if (fd >= 0) { try { fs.closeSync(fd) } catch {}; try { fs.unlinkSync(lockPath) } catch {} }
    if (e?.code !== 'EEXIST') throw e
  }
  const info = inspect(lockPath, o.staleMs, o.liveStaleMs)
  if (!info.exists) return { retry: true }
  if (info.stale && reapStaleLock(lockPath, info, o.staleMs)) return { retry: true }
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw Object.assign(new Error(`락 획득 시간 초과 (${lockPath})`), { code: 'ELOCKTIMEOUT' })
  const base = Math.min(o.retryMaxMs, o.retryMinMs * 1.5 ** Math.min(attempt, 8))
  return { wait: Math.min(remaining, Math.floor(base) + Math.floor(Math.random() * o.retryMinMs)) }
}

/** 락을 잡고 해제 함수를 돌려준다. timeoutMs 안에 못 잡으면 throw. (동기: Atomics.wait로 이벤트 루프를 막는다 — CLI·회전 전용) */
export function acquireLock(lockPath, opts = {}) {
  const o = { ...LOCK_DEFAULTS, ...opts }
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + o.timeoutMs
  const token = crypto.randomBytes(8).toString('hex')
  let attempt = 0
  for (;;) {
    const r = attemptLock(lockPath, o, token, deadline, attempt)
    if (r.release) return r.release
    if (r.wait) { attempt++; sleepSync(r.wait) }
    else if (Date.now() >= deadline) throw Object.assign(new Error(`락 획득 시간 초과 (${lockPath})`), { code: 'ELOCKTIMEOUT' })
  }
}

/** acquireLock의 비동기판(P1-5): 대기를 setTimeout으로 해 이벤트 루프를 막지 않는다 — MCP 서버(mcp.mjs)처럼 비동기 서버용. */
export async function acquireLockAsync(lockPath, opts = {}) {
  const o = { ...LOCK_DEFAULTS, ...opts }
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + o.timeoutMs
  const token = crypto.randomBytes(8).toString('hex')
  let attempt = 0
  for (;;) {
    const r = attemptLock(lockPath, o, token, deadline, attempt)
    if (r.release) return r.release
    if (r.wait) { attempt++; await new Promise((k) => setTimeout(k, r.wait)) }
    else {   // retry: 락이 방금 사라졌거나 stale을 회수했다 — 기한을 확인하고 이벤트 루프에 양보한 뒤 다시 시도한다
      if (Date.now() >= deadline) throw Object.assign(new Error(`락 획득 시간 초과 (${lockPath})`), { code: 'ELOCKTIMEOUT' })
      attempt++; await new Promise((k) => setImmediate(k))
    }
  }
}

export function withFileLock(lockPath, fn, opts) {
  const release = acquireLock(lockPath, opts)
  try { return fn() } finally { release() }
}

/** plugin-seats-*.json 읽기-수정-쓰기 전체를 감싸는 락(하니스 무관 단일 락: 회전이 모든 하니스 파일을 건드리므로). */
export const withSeatsLock = (home, fn, opts) => withFileLock(seatsLockPath(home), fn, opts)

/**
 * plugin-seats-*.json을 읽되, 복호화 실패 항목의 원본 암호문을 `undecryptable`에,
 * 비객체·비문자열 항목을 `rawEntries`에 보존한다.
 * JSON 파싱 실패 또는 최상위가 plain object가 아닌 손상 파일은 `corrupt: true`와 원본 바이트(`rawBuf`)를 돌려준다.
 * (P0 토큰 원문 보존 패턴의 좌석 파일 적용)
 */
export function readSeatsPreservingRaw(home, filePath, keyBuf = null) {
  let buf
  try {
    buf = fs.readFileSync(filePath)
  } catch (e) {
    if (e?.code === 'ENOENT') return { plain: {}, undecryptable: {}, rawEntries: {}, corrupt: false, undecryptableCount: 0 }
    throw e
  }
  const text = buf.toString('utf8').trim()
  if (!text) return { plain: {}, undecryptable: {}, rawEntries: {}, corrupt: false, undecryptableCount: 0 }
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    return { plain: {}, undecryptable: {}, rawEntries: {}, corrupt: true, rawBuf: buf, undecryptableCount: 0 }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { plain: {}, undecryptable: {}, rawEntries: {}, corrupt: true, rawBuf: buf, undecryptableCount: 0 }
  }
  const k = keyBuf || ensureVaultKey(home)
  const plain = {}
  const undecryptable = {}
  const rawEntries = {}
  let undecryptableCount = 0
  for (const [roomId, map] of Object.entries(raw)) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      rawEntries[roomId] = map
      continue
    }
    for (const [personName, val] of Object.entries(map)) {
      if (typeof val !== 'string' || !val) {
        ;(rawEntries[roomId] ??= {})[personName] = val
        continue
      }
      try {
        const dec = decryptMaybeLegacy(val, k, seatCodeAad(roomId, personName))
        ;(plain[roomId] ??= {})[personName] = dec.value
      } catch {
        ;(undecryptable[roomId] ??= {})[personName] = val
        undecryptableCount++
      }
    }
  }
  return { plain, undecryptable, rawEntries, corrupt: false, undecryptableCount }
}

/**
 * 유효 좌석(`plainSeats`)은 암호화해 쓰고, 복호화 실패 항목(`undecryptable`)과
 * 비문자열·비객체 항목(`rawEntries`)은 같은 `(roomId, personName)`이 새 유효 값으로 덮이지 않은 한 원본을 그대로 되쓴다.
 */
export function writeSeatsPreservingRaw(home, filePath, plainSeats, undecryptable = {}, keyBuf = null, rawEntries = {}) {
  const k = keyBuf || ensureVaultKey(home)
  const enc = {}
  for (const [roomId, map] of Object.entries(plainSeats || {})) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue
    for (const [personName, code] of Object.entries(map)) {
      if (typeof code !== 'string' || !code.length) continue
      ;(enc[roomId] ??= {})[personName] = encryptSecret(code, k, seatCodeAad(roomId, personName))
    }
  }
  for (const [roomId, map] of Object.entries(undecryptable || {})) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue
    for (const [personName, rawVal] of Object.entries(map)) {
      if (typeof rawVal !== 'string' || !rawVal.length) continue
      if (enc[roomId]?.[personName] !== undefined) continue
      ;(enc[roomId] ??= {})[personName] = rawVal
    }
  }
  for (const [roomId, val] of Object.entries(rawEntries || {})) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      if (enc[roomId] === undefined) enc[roomId] = val
      continue
    }
    for (const [personName, rawVal] of Object.entries(val)) {
      if (enc[roomId]?.[personName] !== undefined) continue
      ;(enc[roomId] ??= {})[personName] = rawVal
    }
  }
  atomicWrite0600(filePath, JSON.stringify(enc))
}

/** 비밀값 없이 좌석 파일 상태(정상/복호화 실패 건수·손상 여부)를 보고한다. */
export function inspectSeatFile(home, filePath, keyBuf = null) {
  const res = readSeatsPreservingRaw(home, filePath, keyBuf)
  const plainCount = Object.values(res.plain).reduce((acc, m) => acc + Object.keys(m).length, 0)
  const undecryptableRooms = Object.keys(res.undecryptable)
  return {
    corrupt: res.corrupt,
    plainCount,
    undecryptableCount: res.undecryptableCount,
    undecryptableRooms,
  }
}

/** 복호화 불가 항목을 명시적으로 정리한다(운영자/유지보수용, 락 안에서 수행). */
export function pruneUndecryptableSeats(home, filePath, { dryRun = false, lockOpts } = {}) {
  return withSeatsLock(home, () => {
    const res = readSeatsPreservingRaw(home, filePath)
    if (res.corrupt) {
      throw Object.assign(new Error(`손상된 좌석 파일은 자동 정리할 수 없습니다 (${filePath})`), { code: 'ESEATSCORRUPT' })
    }
    const prunedCount = res.undecryptableCount
    const remainingPlainCount = Object.values(res.plain).reduce((acc, m) => acc + Object.keys(m).length, 0)
    if (!dryRun && prunedCount > 0) {
      writeSeatsPreservingRaw(home, filePath, res.plain, {}, null, res.rawEntries)
    }
    return { prunedCount, remainingPlainCount, dryRun: !!dryRun }
  }, lockOpts)
}

/** 락을 이미 쥔 상태에서 좌석 하나를 넣거나(code) 뺀다(code 없음) — keepSeat·keepSeatAsync 공용 본체. */
function applySeat(home, file, room, name, code, opts = {}) {
  if (code && opts.expectedEpoch !== undefined) {
    const currentEpoch = readRotationEpoch(home)
    if (currentEpoch !== opts.expectedEpoch) {
      return { skippedStale: true, currentEpoch }
    }
  }
  const res = readSeatsPreservingRaw(home, file)
  if (res.corrupt) {
    if (opts.failOnCorrupt) {
      throw Object.assign(new Error(`손상된 좌석 파일입니다 (${file}). 백업 또는 복구가 필요합니다.`), { code: 'ESEATSCORRUPT' })
    }
    const backupPath = `${file}.corrupt.${Date.now()}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
    atomicWrite0600(backupPath, res.rawBuf)
    console.error(`[seats] 경고: 손상된 좌석 파일(${file})을 백업(${backupPath}) 후 새 파일로 기록합니다.`)
  } else if (res.undecryptableCount > 0) {
    console.error(`[seats] 경고: 복호화할 수 없는 좌석 항목 ${res.undecryptableCount}건을 원문 보존했습니다 (${file}).`)
  }
  const { plain: s, undecryptable, rawEntries } = res
  if (code) {
    ;(s[room] ??= {})[name] = code
    if (undecryptable[room]) {
      delete undecryptable[room][name]
      if (!Object.keys(undecryptable[room]).length) delete undecryptable[room]
    }
    if (rawEntries[room] && typeof rawEntries[room] === 'object' && !Array.isArray(rawEntries[room])) {
      delete rawEntries[room][name]
      if (!Object.keys(rawEntries[room]).length) delete rawEntries[room]
    }
  } else {
    if (s[room]) {
      delete s[room][name]
      if (!Object.keys(s[room]).length) delete s[room]
    }
    if (undecryptable[room]) {
      delete undecryptable[room][name]
      if (!Object.keys(undecryptable[room]).length) delete undecryptable[room]
    }
    if (rawEntries[room] && typeof rawEntries[room] === 'object' && !Array.isArray(rawEntries[room])) {
      delete rawEntries[room][name]
      if (!Object.keys(rawEntries[room]).length) delete rawEntries[room]
    }
  }
  writeSeatsPreservingRaw(home, file, s, undecryptable, null, rawEntries)
  return { skippedStale: false }
}

/** 좌석 하나를 넣거나(code) 뺀다(code 없음). 읽기-수정-쓰기를 락 안에서 한다 — mcp.mjs keep()의 본체. */
export function keepSeat(home, file, room, name, code, opts) {
  return withSeatsLock(home, () => applySeat(home, file, room, name, code, opts), opts)
}

/** keepSeat의 비동기판(P1-5): 락 대기 중에도 이벤트 루프가 돈다(mcp.mjs keep()용). */
export async function keepSeatAsync(home, file, room, name, code, opts) {
  const release = await acquireLockAsync(seatsLockPath(home), opts)
  try { return applySeat(home, file, room, name, code, opts) } finally { release() }
}

/**
 * N2 복구 경로(P2 비평 P1): expectedEpoch으로 keep을 시도하고, 대기 중 회전이 끼어들어
 * stale skip되면 다음 순서로 좌석을 보존한다.
 *   1. 디스크 좌석 재조회 — 회전이 참가자를 보고 새 코드를 써줬으면 그 코드를 쓴다.
 *   2. 없으면 fresh epoch으로 1회 재시도한다.
 *   3. 그래도 skip이면 디스크를 다시 확인한 뒤, 없으면 s.code로 epoch 조건 없이 keep한다
 *      (회전이 참가자를 놓쳐 좌석 항목 자체가 없는 경우).
 * 1번을 재시도보다 먼저 두는 이유: fresh-epoch 재시도가 회전이 써준 새 코드를
 * 회전 전 s.code로 덮어써 버리는 것을 막기 위해서다.
 * `_beforeRetry`는 테스트 전용 훅(재시도 직전에 epoch을 한 번 더 올리는 경합 재현용).
 * 반환: { code, skippedStale: false, recoveredFromDisk?, recoveredByRetry?, recoveredByRewrite? }
 */
export async function keepSeatWithRecovery(home, file, room, name, code, opts = {}) {
  const first = await keepSeatAsync(home, file, room, name, code, {
    ...opts,
    expectedEpoch: opts.expectedEpoch ?? readRotationEpoch(home),
  })
  if (!first?.skippedStale) return { code, skippedStale: false }
  const onDisk = readEncryptedSeats(home, file)?.[room]?.[name]
  if (onDisk) return { code: onDisk, skippedStale: false, recoveredFromDisk: true }
  const freshEpoch = readRotationEpoch(home)
  opts._beforeRetry?.()
  const retry = await keepSeatAsync(home, file, room, name, code, { ...opts, expectedEpoch: freshEpoch })
  if (!retry?.skippedStale) return { code, skippedStale: false, recoveredByRetry: true }
  const onDiskAgain = readEncryptedSeats(home, file)?.[room]?.[name]
  if (onDiskAgain) return { code: onDiskAgain, skippedStale: false, recoveredFromDisk: true }
  await keepSeatAsync(home, file, room, name, code, { ...opts, expectedEpoch: undefined })
  return { code, skippedStale: false, recoveredByRewrite: true }
}
