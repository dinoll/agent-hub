// Room soft-delete trash, restore, and 30-day retention purge for agent-hub.
//
// Design decisions:
//   - Soft-delete moves `<HOME>/rooms/<id>.json` to `<HOME>/trash/rooms/<id>.json`
//     (directories mode 0700, files mode 0600) instead of unlinking permanently.
//   - Deletion metadata is stored in a sibling sidecar `<HOME>/trash/rooms/<id>.meta.json`
//     (mode 0600), matching the fork's `*.token.meta.json` convention and avoiding
//     single-index drift across concurrent or partial operations.
//   - Static mirrors (`~/workspace/research_notes/agent-hub/mirror/`) are NEVER modified
//     or deleted by trash, restore, or purge; they remain an audit trail.
//   - Permanent deletion (purge) strictly enforces a 30-day minimum retention window
//     (`now - deletedAt >= 30 days`) with fail-closed behavior: entries missing valid
//     `deletedAt` metadata or younger than 30 days are NEVER purged.
//
// Security invariant:
//   - Never read, copy, log, or emit participant tokens or server keys in metadata or outputs.

import fs from 'node:fs'
import path from 'node:path'

export const RETENTION_DAYS = 30
export const MS_PER_DAY = 24 * 60 * 60 * 1000
export const RETENTION_MS = RETENTION_DAYS * MS_PER_DAY
export const ROOM_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/

export function validateRoomId(roomId) {
  const id = String(roomId || '')
  if (!ROOM_ID_RE.test(id)) {
    throw Object.assign(new Error(`올바르지 않은 방 ID입니다: ${id}`), { c: 400, code: 'invalid_room_id' })
  }
  return id
}

export function roomsDir(home) {
  return path.join(home, 'rooms')
}

export function trashDir(home) {
  return path.join(home, 'trash')
}

export function trashRoomsDir(home) {
  return path.join(home, 'trash', 'rooms')
}

export function activeRoomPath(home, roomId) {
  return path.join(roomsDir(home), `${validateRoomId(roomId)}.json`)
}

export function trashedRoomPath(home, roomId) {
  return path.join(trashRoomsDir(home), `${validateRoomId(roomId)}.json`)
}

export function trashedMetaPath(home, roomId) {
  return path.join(trashRoomsDir(home), `${validateRoomId(roomId)}.meta.json`)
}

export function ensureTrashDirs(home) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const td = trashDir(home)
  const trd = trashRoomsDir(home)
  fs.mkdirSync(td, { recursive: true, mode: 0o700 })
  fs.chmodSync(td, 0o700)
  fs.mkdirSync(trd, { recursive: true, mode: 0o700 })
  fs.chmodSync(trd, 0o700)
  return trd
}

function safeRoomSummary(roomObj, roomId) {
  const title = String(roomObj?.title || roomObj?.topic || roomId).trim().slice(0, 200) || roomId
  const kind = String(roomObj?.kind || 'chat')
  const status = String(roomObj?.status || 'done')
  const messageCount = Array.isArray(roomObj?.messages) ? roomObj.messages.length : 0
  const createdAt = typeof roomObj?.createdAt === 'number' && Number.isFinite(roomObj.createdAt) ? Math.floor(roomObj.createdAt) : null
  return { title, kind, status, messageCount, createdAt }
}

/**
 * Move `<home>/rooms/<id>.json` into `<home>/trash/rooms/<id>.json` and write
 * `<home>/trash/rooms/<id>.meta.json` with `deletedAt` and 30-day retention metadata.
 */
export function moveRoomToTrash(home, roomOrId, { now = Date.now(), reason = 'owner_delete', renameFn = fs.renameSync } = {}) {
  const roomId = validateRoomId(typeof roomOrId === 'string' ? roomOrId : roomOrId?.id)
  const src = activeRoomPath(home, roomId)
  if (!fs.existsSync(src)) {
    throw Object.assign(new Error(`방 파일이 없습니다: ${roomId}`), { c: 404, code: 'room_file_missing' })
  }

  ensureTrashDirs(home)
  const dst = trashedRoomPath(home, roomId)
  const metaFile = trashedMetaPath(home, roomId)
  // 같은 id가 이미 휴지통에 있으면 덮어쓰지 않고 거부한다(복원은 파일명=방 id로 찾으므로 접미사 방식은 쓰지 않는다). 먼저 복원하거나 퍼지해야 한다.
  if (fs.existsSync(dst)) {
    throw Object.assign(new Error(`휴지통에 같은 ID의 방이 이미 있습니다: ${roomId} (먼저 복원하거나 퍼지하세요)`), { c: 409, code: 'trash_id_conflict' })
  }

  let summaryObj = typeof roomOrId === 'object' && roomOrId !== null ? roomOrId : null
  if (!summaryObj) {
    try {
      summaryObj = JSON.parse(fs.readFileSync(src, 'utf8'))
    } catch {
      summaryObj = null
    }
  }

  const deletedAt = Math.floor(now)
  const purgeAfter = deletedAt + RETENTION_MS
  const summary = safeRoomSummary(summaryObj, roomId)
  const meta = {
    version: 1,
    id: roomId,
    title: summary.title,
    kind: summary.kind,
    status: summary.status,
    messageCount: summary.messageCount,
    createdAt: summary.createdAt,
    deletedAt,
    deletedAtIso: new Date(deletedAt).toISOString(),
    purgeAfter,
    purgeAfterIso: new Date(purgeAfter).toISOString(),
    retentionDays: RETENTION_DAYS,
    reason: String(reason || 'owner_delete'),
  }
  // 순서: meta를 tmp에 먼저 쓴다(실패하면 방은 그대로) → 방 rename → meta rename(커밋). 어느 단계가 실패해도 방은 원위치로 돌아간다.
  const metaTmp = `${metaFile}.tmp`
  try {
    fs.writeFileSync(metaTmp, JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 })
    fs.chmodSync(metaTmp, 0o600)
  } catch (e) {
    try { fs.unlinkSync(metaTmp) } catch {}
    throw e
  }
  try {
    renameFn(src, dst)
  } catch (e) {
    try { fs.unlinkSync(metaTmp) } catch {}
    throw e
  }
  try {
    renameFn(metaTmp, metaFile)
    fs.chmodSync(dst, 0o600)
  } catch (e) {
    try { fs.renameSync(dst, src) } catch (re) {
      console.error('휴지통 롤백 실패(방 파일이 휴지통에 남음)', roomId, re.message)
    }
    try { fs.unlinkSync(metaTmp) } catch {}
    throw e
  }

  return { id: roomId, roomPath: dst, metaPath: metaFile, meta }
}

export const STALE_META_TMP_MS = 5 * 60 * 1000   // meta tmp 잔존 유예: moveRoomToTrash는 tmp를 수 ms 안에
// 커밋하므로, 이보다 오래된 .meta.json.tmp은 실패·크래시로 남은 고아로 보고 list/purge가 치운다.
// 유예가 없으면 진행 중인 이동의 tmp를 지워 삭제를 실패하게 할 수 있다.
export function cleanStaleMetaTmp(home, { now = Date.now(), staleMs = STALE_META_TMP_MS } = {}) {
  const trd = trashRoomsDir(home)
  const cleaned = []
  if (!fs.existsSync(trd)) return cleaned
  for (const name of fs.readdirSync(trd)) {
    if (!name.endsWith('.meta.json.tmp')) continue
    const fp = path.join(trd, name)
    try {
      const st = fs.lstatSync(fp)
      if (!st.isFile() || now - st.mtimeMs < staleMs) continue
      fs.unlinkSync(fp)
      cleaned.push({ id: name.slice(0, -'.meta.json.tmp'.length), fileName: name })
    } catch {}
  }
  return cleaned
}

function readTrashMeta(metaFile) {
  try {
    const raw = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
    const deletedAt = raw?.deletedAt
    const valid = typeof deletedAt === 'number' && Number.isFinite(deletedAt) && deletedAt > 0
    return { raw, valid, deletedAt: valid ? Math.floor(deletedAt) : null }
  } catch {
    return { raw: null, valid: false, deletedAt: null }
  }
}

/**
 * List rooms currently in `<home>/trash/rooms/` without ever reading participant tokens.
 */
export function listTrashedRooms(home, { now = Date.now() } = {}) {
  const trd = trashRoomsDir(home)
  if (!fs.existsSync(trd)) return []
  cleanStaleMetaTmp(home, { now })   // 고아 meta tmp 치우기(비평 #9 ②-7)
  const entries = []
  for (const name of fs.readdirSync(trd)) {
    if (!name.endsWith('.json') || name.endsWith('.meta.json')) continue
    const id = name.slice(0, -5)
    if (!ROOM_ID_RE.test(id)) continue

    const metaFile = path.join(trd, `${id}.meta.json`)
    const { raw, valid, deletedAt } = readTrashMeta(metaFile)
    const ageMs = valid ? Math.max(0, now - deletedAt) : null
    const remainingMs = valid ? Math.max(0, RETENTION_MS - (now - deletedAt)) : null
    const eligibleForPurge = valid && (now - deletedAt) >= RETENTION_MS

    entries.push({
      id,
      title: String(raw?.title || id),
      kind: String(raw?.kind || 'chat'),
      status: String(raw?.status || 'done'),
      messageCount: typeof raw?.messageCount === 'number' ? raw.messageCount : null,
      createdAt: typeof raw?.createdAt === 'number' ? raw.createdAt : null,
      deletedAt,
      deletedAtIso: valid ? new Date(deletedAt).toISOString() : null,
      purgeAfter: valid ? deletedAt + RETENTION_MS : null,
      purgeAfterIso: valid ? new Date(deletedAt + RETENTION_MS).toISOString() : null,
      ageDays: ageMs !== null ? Number((ageMs / MS_PER_DAY).toFixed(2)) : null,
      daysRemaining: remainingMs !== null ? Math.ceil(remainingMs / MS_PER_DAY) : null,
      eligibleForPurge,
      metaValid: valid,
    })
  }

  entries.sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0) || a.id.localeCompare(b.id))
  return entries
}

/**
 * Restore `<home>/trash/rooms/<id>.json` back to `<home>/rooms/<id>.json`
 * and remove its sidecar `.meta.json` receipt.
 */
export function restoreRoomFromTrash(home, roomId) {
  const id = validateRoomId(roomId)
  const src = trashedRoomPath(home, id)
  const metaFile = trashedMetaPath(home, id)
  const dst = activeRoomPath(home, id)

  if (!fs.existsSync(src)) {
    throw Object.assign(new Error(`휴지통에 없는 방입니다: ${id}`), { c: 404, code: 'trash_not_found' })
  }
  if (fs.existsSync(dst)) {
    throw Object.assign(new Error(`이미 같은 ID의 방이 존재합니다: ${id}`), { c: 409, code: 'room_already_exists' })
  }

  // Verify the trashed room JSON is readable before moving it back into active rooms/.
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(src, 'utf8'))
  } catch (e) {
    throw Object.assign(new Error(`휴지통 방 파일이 손상되었습니다: ${id} (${e.message})`), { c: 500, code: 'corrupt_trash_room' })
  }
  if (!parsed || typeof parsed !== 'object' || parsed.id !== id) {
    throw Object.assign(new Error(`휴지통 방 파일 ID가 일치하지 않습니다: ${id}`), { c: 500, code: 'corrupt_trash_room' })
  }

  fs.mkdirSync(roomsDir(home), { recursive: true, mode: 0o700 })
  fs.chmodSync(roomsDir(home), 0o700)
  fs.renameSync(src, dst)
  fs.chmodSync(dst, 0o600)
  try {
    if (fs.existsSync(metaFile)) fs.unlinkSync(metaFile)
  } catch {}

  return { id, roomPath: dst }
}

/**
 * Permanently delete trashed rooms whose `deletedAt` is at least 30 days old.
 * Fail-closed: never purges rooms younger than 30 days or missing valid `deletedAt` metadata.
 */
export function purgeExpiredTrash(home, { now = Date.now(), dryRun = false } = {}) {
  const trd = trashRoomsDir(home)
  const purged = []
  const kept = []
  const skipped = []

  if (!fs.existsSync(trd)) {
    return { now, retentionDays: RETENTION_DAYS, dryRun: !!dryRun, purged, kept, skipped }
  }
  cleanStaleMetaTmp(home, { now })   // 고아 meta tmp 치우기(비평 #9 ②-7)
  for (const name of fs.readdirSync(trd).sort()) {
    if (!name.endsWith('.json') || name.endsWith('.meta.json')) continue
    const id = name.slice(0, -5)
    if (!ROOM_ID_RE.test(id)) continue

    const roomFile = path.join(trd, `${id}.json`)
    const metaFile = path.join(trd, `${id}.meta.json`)
    const { raw, valid, deletedAt } = readTrashMeta(metaFile)

    if (!valid) {
      // Fail-closed: refuse to permanently delete if deletedAt metadata is missing/corrupt.
      skipped.push({ id, reason: 'invalid_meta' })
      continue
    }

    const ageMs = now - deletedAt
    const ageDays = Number((Math.max(0, ageMs) / MS_PER_DAY).toFixed(2))
    const info = {
      id,
      title: String(raw?.title || id),
      deletedAt,
      deletedAtIso: new Date(deletedAt).toISOString(),
      ageDays,
    }

    if (ageMs < RETENTION_MS) {
      kept.push({ ...info, daysRemaining: Math.ceil((RETENTION_MS - ageMs) / MS_PER_DAY) })
      continue
    }

    if (!dryRun) {
      fs.unlinkSync(roomFile)
      try {
        if (fs.existsSync(metaFile)) fs.unlinkSync(metaFile)
      } catch {}
    }
    purged.push(info)
  }

  return { now, retentionDays: RETENTION_DAYS, dryRun: !!dryRun, purged, kept, skipped }
}
