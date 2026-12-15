// P1-1 regression tests: artifact write-failure fallback (no original text loss), symlink/owner safety,
// 30-day trash-based retention/purge (including fallback roots), untrimmed preservation, surrogate safety, and NaN handling.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as R from '../room.mjs'
import {
  ARTIFACT_RETENTION_DAYS,
  DEFAULT_ARTIFACT_RETENTION_DAYS,
  formatToolOutput,
  parseRetentionDays,
  purgeExpiredArtifacts,
  purgeExpiredArtifactTrash,
  safeSlice,
  saveArtifactToRoot,
  saveOverflowArtifact,
  splitIntoChunks,
} from '../tool-bridge.mjs'

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = str.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i++
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true
    }
  }
  return false
}

test('P1-1: primary artifact write failure falls back to HOME/artifacts-fallback or explicit fallbackDir with 0600 full text preserved', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-art-primary-'))
  const FB = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-art-fallback-'))
  try {
    // Block primary artifacts dir with a regular file
    fs.writeFileSync(path.join(H, 'artifacts'), 'blocker', { mode: 0o600 })
    const raw = 'FALLBACK-HEADER-' + '가나다라1234'.repeat(900)
    assert.ok(raw.length > R.MAX)

    // 1) Default fallback (no fallbackDir passed) prefers <HOME>/artifacts-fallback
    const resDefault = formatToolOutput(raw, { home: H, roomId: 'room-homefb', tool: 'agy' })
    assert.equal(resDefault.truncated, true)
    assert.equal(resDefault.artifactPath, null)
    assert.ok(resDefault.fallbackPath?.startsWith(path.join(H, 'artifacts-fallback')))
    assert.equal(fs.statSync(resDefault.fallbackPath).mode & 0o777, 0o600)
    assert.equal(fs.readFileSync(resDefault.fallbackPath, 'utf8'), raw)

    // 2) Explicit fallbackDir
    const res = formatToolOutput(raw, { home: H, fallbackDir: FB, roomId: 'room-fb', tool: 'agy' })
    assert.equal(res.truncated, true)
    assert.equal(res.artifactPath, null, 'primary artifactPath should be null when primary fails')
    assert.ok(res.fallbackPath, 'fallbackPath must be populated when fallback succeeds')
    assert.ok(res.text.length <= R.MAX)
    assert.ok(res.text.includes(res.fallbackPath), 'message must point to fallback artifact path')
    assert.equal(fs.statSync(res.fallbackPath).mode & 0o777, 0o600)
    assert.equal(fs.readFileSync(res.fallbackPath, 'utf8'), raw, 'fallback artifact must preserve 100% of original text')
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
    fs.rmSync(FB, { recursive: true, force: true })
  }
})

test('P1-1 (B2): symlinked fallback root is rejected without following symlink or modifying target', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-art-sym-h-'))
  const FB = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-art-sym-fb-'))
  const VICTIM = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-art-sym-victim-'))
  try {
    fs.chmodSync(VICTIM, 0o755)
    fs.writeFileSync(path.join(H, 'artifacts'), 'blocker', { mode: 0o600 })
    // Place symlink at FB/agenthub-artifacts pointing to VICTIM
    fs.symlinkSync(VICTIM, path.join(FB, 'agenthub-artifacts'))

    const raw = 'SYMLINK-TEST-' + 'A'.repeat(6500)
    const res = formatToolOutput(raw, { home: H, fallbackDir: FB, roomId: 'room-sym', tool: 'claude' })
    assert.equal(res.artifactPath, null)
    assert.equal(res.fallbackPath, null, 'symlinked fallback root must be rejected')
    assert.ok(Array.isArray(res.chunks) && res.chunks.length >= 2, 'must fall through to chunking when fallback is symlink')
    assert.deepEqual(fs.readdirSync(VICTIM), [], 'symlink target directory must remain completely untouched')
    assert.equal(fs.statSync(VICTIM).mode & 0o777, 0o755, 'symlink target permissions must not be chmodded')
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
    fs.rmSync(FB, { recursive: true, force: true })
    fs.rmSync(VICTIM, { recursive: true, force: true })
  }
})

test('P1-1: double write failure (primary + fallback blocked) splits into <=MAX chunks without losing text', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-art-dbl1-'))
  const FB = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-art-dbl2-'))
  try {
    fs.writeFileSync(path.join(H, 'artifacts'), 'blocker', { mode: 0o600 })
    fs.writeFileSync(path.join(FB, 'agenthub-artifacts'), 'blocker', { mode: 0o600 })
    const raw = 'START-' + '0123456789'.repeat(1300) + '-END'
    assert.ok(raw.length > R.MAX * 2)

    const res = formatToolOutput(raw, { home: H, fallbackDir: FB, roomId: 'room-dbl', tool: 'claude' })
    assert.equal(res.truncated, true)
    assert.equal(res.artifactPath, null)
    assert.equal(res.fallbackPath, null)
    assert.ok(Array.isArray(res.chunks) && res.chunks.length >= 3)
    for (const c of res.chunks) {
      assert.ok(c.length <= R.MAX, `chunk length ${c.length} must be <= ${R.MAX}`)
    }
    assert.equal(res.text, res.chunks[0])
    assert.ok(res.chunks[0].includes('START-'))
    assert.ok(res.chunks[res.chunks.length - 1].includes('-END'))
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
    fs.rmSync(FB, { recursive: true, force: true })
  }
})

test('P1-1 (B1 & B3): purgeExpiredArtifacts defaults to 30d, moves primary AND fallback expired files to trash/artifacts with metadata, and purgeExpiredArtifactTrash enforces 30d fail-closed', () => {
  assert.equal(DEFAULT_ARTIFACT_RETENTION_DAYS, 30)
  assert.ok(ARTIFACT_RETENTION_DAYS >= 30 || ARTIFACT_RETENTION_DAYS === 0)
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-art-purge-'))
  const FB = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-art-purge-fb-'))
  try {
    const now = Date.UTC(2026, 11, 15, 12, 0, 0)
    const oldPrimary = saveOverflowArtifact('old-primary-body', { home: H, roomId: 'room-old', tool: 'agy', now: now - 35 * 86400e3 })
    const freshPrimary = saveOverflowArtifact('fresh-primary-body', { home: H, roomId: 'room-mix', tool: 'codex', now: now - 10 * 86400e3 })
    const oldHomeFb = saveArtifactToRoot(path.join(H, 'artifacts-fallback'), 'old-homefb-body', { roomId: 'room-fb1', tool: 'claude', now: now - 31 * 86400e3 })
    const oldExtFb = saveArtifactToRoot(path.join(FB, 'agenthub-artifacts'), 'old-extfb-body', { roomId: 'room-fb2', tool: 'dots', now: now - 40 * 86400e3 })

    const setAge = (fp, daysAgo) => {
      const t = (now - daysAgo * 86400e3) / 1000
      fs.utimesSync(fp, t, t)
    }
    setAge(oldPrimary, 35)
    setAge(freshPrimary, 10)
    setAge(oldHomeFb, 31)
    setAge(oldExtFb, 40)

    const res = purgeExpiredArtifacts({ home: H, fallbackDir: FB, retentionDays: 30, now })
    assert.equal(res.trashedFiles, 3, 'primary + home fallback + explicit fallback expired files must all be moved to trash')
    assert.equal(res.removedFiles, 3)
    assert.equal(res.removedDirs, 3)
    assert.equal(res.keptFiles, 1)

    // Source files moved out, NOT permanently deleted — verify contents exist in <H>/trash/artifacts/
    assert.equal(fs.existsSync(oldPrimary), false)
    assert.equal(fs.existsSync(oldHomeFb), false)
    assert.equal(fs.existsSync(oldExtFb), false)
    assert.equal(fs.existsSync(freshPrimary), true)

    const trashedPrimary = path.join(H, 'trash', 'artifacts', 'room-old', path.basename(oldPrimary))
    const trashedHomeFb = path.join(H, 'trash', 'artifacts', 'room-fb1', path.basename(oldHomeFb))
    const trashedExtFb = path.join(H, 'trash', 'artifacts', 'room-fb2', path.basename(oldExtFb))
    assert.equal(fs.readFileSync(trashedPrimary, 'utf8'), 'old-primary-body')
    assert.equal(fs.readFileSync(trashedHomeFb, 'utf8'), 'old-homefb-body')
    assert.equal(fs.readFileSync(trashedExtFb, 'utf8'), 'old-extfb-body')
    assert.equal(fs.statSync(trashedPrimary).mode & 0o777, 0o600)

    const meta = JSON.parse(fs.readFileSync(`${trashedPrimary}.meta.json`, 'utf8'))
    assert.equal(meta.deletedAt, now)
    assert.equal(meta.retentionDays, 30)
    assert.equal(meta.purgeAfter, now + 30 * 86400e3)

    // Trash purge BEFORE 30 days keeps all 3 files
    const earlyPurge = purgeExpiredArtifactTrash({ home: H, now: now + 29 * 86400e3 })
    assert.equal(earlyPurge.purged.length, 0)
    assert.equal(earlyPurge.kept.length, 3)
    assert.equal(fs.existsSync(trashedPrimary), true)

    // Corrupt one meta file to verify fail-closed behavior
    fs.writeFileSync(`${trashedExtFb}.meta.json`, '{corrupt', { mode: 0o600 })

    // Trash purge AT 30 days permanently deletes only entries with valid meta >= 30d
    const finalPurge = purgeExpiredArtifactTrash({ home: H, now: now + 30 * 86400e3 })
    assert.equal(finalPurge.purged.length, 2)
    assert.equal(finalPurge.skipped.length, 1)
    assert.equal(fs.existsSync(trashedPrimary), false)
    assert.equal(fs.existsSync(trashedHomeFb), false)
    assert.equal(fs.existsSync(trashedExtFb), true, 'corrupt meta trash entry must fail-closed and not be deleted')

    // Missing artifacts dir is a safe no-op
    const emptyRes = purgeExpiredArtifacts({ home: path.join(H, 'nonexistent'), includeFallback: false, retentionDays: 30, now })
    assert.equal(emptyRes.trashedFiles, 0)
    assert.equal(emptyRes.removedDirs, 0)
    assert.equal(emptyRes.keptFiles, 0)
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
    fs.rmSync(FB, { recursive: true, force: true })
  }
})

test('P1-1 (non-blocking): untrimmed original preservation, surrogate-pair safe slicing/chunking, and NaN retentionDays fallback', () => {
  const H = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-art-nb-'))
  try {
    // 1. Untrimmed original text (leading/trailing newlines & spaces) preserved verbatim in artifact
    const untrimmed = '\n  ```js\n' + 'x'.repeat(6100) + '\n```  \n\n'
    const res = formatToolOutput(untrimmed, { home: H, roomId: 'room-trim', tool: 'agy' })
    assert.equal(res.truncated, true)
    assert.ok(res.artifactPath)
    assert.equal(fs.readFileSync(res.artifactPath, 'utf8'), untrimmed, 'artifact must preserve untrimmed original text verbatim')

    // 2. Surrogate-pair safety in safeSlice, formatToolOutput, and splitIntoChunks
    const emojis = '😀🚀🎉'.repeat(2500) // 15000 UTF-16 code units, all surrogate pairs
    assert.equal(hasLoneSurrogate(safeSlice(emojis, 1)), false)
    assert.equal(hasLoneSurrogate(safeSlice(emojis, 3)), false)
    assert.equal(safeSlice(emojis, 3).length, 2)

    const emojiRes = formatToolOutput(emojis, { home: H, roomId: 'room-emoji', tool: 'claude' })
    assert.equal(hasLoneSurrogate(emojiRes.text), false, 'formatted head must not split surrogate pairs')
    assert.ok(emojiRes.text.length <= R.MAX)

    const chunks = splitIntoChunks(emojis, 120)
    assert.ok(chunks.length > 10)
    for (const c of chunks) {
      assert.ok(c.length <= 120, `chunk length ${c.length} > 120`)
      assert.equal(hasLoneSurrogate(c), false, 'splitIntoChunks must not split surrogate pairs')
    }

    // 3. NaN / negative / zero retentionDays handling
    assert.equal(parseRetentionDays('abc'), 30)
    assert.equal(parseRetentionDays('-10'), 30)
    assert.equal(parseRetentionDays(''), 30)
    assert.equal(parseRetentionDays(undefined), 30)
    assert.equal(parseRetentionDays('0'), 0)
    assert.equal(parseRetentionDays('45'), 45)
  } finally {
    fs.rmSync(H, { recursive: true, force: true })
  }
})
