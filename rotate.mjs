// Safe key rotation & seat resynchronization runner for agent-hub (`hub rotate`).
//
// Rotates owner/spectator/plugin keys (with new expiry metadata), reissues and AES-256-GCM
// encrypts all room participant tokens, synchronizes and encrypts all plugin-seats-*.json
// files, reloads or restarts the fork server, and verifies that new keys work while old keys
// are immediately rejected with 403.
//
// Security invariant: never prints or logs raw token values (lengths and sha256 prefixes only).
// Isolation invariant: never touches upstream aigit (port 48610 / ~/.agenttalk).

import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import {
  KEY_KINDS,
  atomicWrite0600,
  defaultTtlDays,
  ensureVaultKey,
  fingerprint,
  preparseRooms,
  pruneCorruptSeatBackups,
  pruneVaultBackups,
  rotateParticipantsAndSeats,
  rotateVaultKey,
  vaultKeyPath,
  writeRotatedKey,
} from './keys.mjs'
import { acquireLock, bumpRotationEpoch, rotateLockPath, seatsLockPath } from './seat-lock.mjs'

const sleep = (ms) => new Promise((k) => setTimeout(k, ms))

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  // Treat zombie ('Z') processes as exited (e.g., when parent is blocked in spawnSync).
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const rp = stat.lastIndexOf(')')
    if (rp >= 0 && stat.slice(rp + 2, rp + 3) === 'Z') return false
  } catch {}
  return true
}

function cmdlineOf(pid) {
  const r = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })
  return (r.stdout || '').trim()
}

export function findServerPid(home, dir) {
  const pidFile = path.join(home, 'server.pid')
  try {
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim())
    if (isPidAlive(pid)) {
      const cmd = cmdlineOf(pid)
      if (cmd.includes('server.mjs')) return pid
    }
  } catch {}

  // Legacy fallback (before server.pid existed): ONLY for the live agent-hub fork home.
  if (path.resolve(home) === '/home/hatch/.agenthub') {
    const target = path.join(path.resolve(dir), 'server.mjs')
    const r = spawnSync('pgrep', ['-f', target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')], { encoding: 'utf8' })
    if (r.status === 0 && r.stdout) {
      for (const line of r.stdout.split(/\r?\n/)) {
        const pid = Number(line.trim())
        if (isPidAlive(pid)) {
          const cmd = cmdlineOf(pid)
          if (cmd.includes(target) && !cmd.includes('/tools/aigit/')) return pid
        }
      }
    }
  }
  return null
}

async function waitForExit(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await sleep(80)
  }
  return !isPidAlive(pid)
}

async function waitForHello(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/hello`, { signal: AbortSignal.timeout(1500) })
      if (r.ok) {
        const j = await r.json().catch(() => null)
        if (j?.app === 'agenttalk') return j
      }
    } catch {}
    await sleep(100)
  }
  return null
}

function startServer(home, port, dir) {
  const startScript = path.join(dir, 'start-hub.sh')
  if (path.resolve(home) === '/home/hatch/.agenthub' && Number(port) === 48710 && fs.existsSync(startScript)) {
    const r = spawnSync('bash', [startScript], { encoding: 'utf8', env: process.env })
    if (r.status !== 0) throw new Error(`start-hub.sh 실패: ${(r.stderr || r.stdout || '').trim()}`)
    const pid = Number((r.stdout || '').trim().split(/\s+/).pop())
    return Number.isInteger(pid) ? pid : null
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const out = fs.openSync(path.join(home, 'server.log'), 'a')
  const child = spawn(process.execPath, [path.join(dir, 'server.mjs')], {
    detached: true,
    stdio: ['ignore', out, out],
    env: {
      ...process.env,
      AGENTTALK_HOME: home,
      AGENTTALK_PORT: String(port),
      AGENTTALK_NO_AUTOUPDATE: '1',
    },
    windowsHide: true,
  })
  child.unref()
  fs.closeSync(out)
  return child.pid
}

// 동시에 두 회전이 돌면 키·방 파일을 서로 덮어쓴다 → 회전 전체를 배타적 락(rotate.lock)으로 감싼다(대기 없이 즉시 거부).
export async function rotateHub(opts = {}) {
  const home = opts.home
  let release
  try { release = acquireLock(rotateLockPath(home), { timeoutMs: 0, staleMs: 10 * 60_000 }) }
  catch (e) {
    if (e?.code !== 'ELOCKTIMEOUT') throw e   // EACCES·EROFS·ENOSPC 등 실제 오류는 그대로(경합 메시지로 가리지 않는다)
    throw new Error(`다른 hub rotate가 진행 중입니다 (${rotateLockPath(home)}). 끝난 뒤 다시 실행하세요`)
  }
  try { return await rotateHubLocked(opts) } finally { release() }
}

async function rotateHubLocked({
  home,
  port,
  dir,
  only = KEY_KINDS,
  ttlDays = defaultTtlDays(),
  skipParticipants = false,
  rekeyVault = false,
  mode = 'restart', // 'restart' | 'reload' | 'disk'
  seatsLockTimeoutMs,
} = {}) {
  const kinds = [...new Set(only)].filter((k) => KEY_KINDS.includes(k))
  const existingPid = findServerPid(home, dir)
  let stoppedPid = null

  // P0-3: 서버 가동 중 위험한 조합은 아무것도 바꾸기 전에 거부한다(restart 모드는 서버를 먼저 SIGTERM으로 내리므로 안전 — 그대로 유지).
  if (rekeyVault && skipParticipants) {
    throw new Error('--rekey-vault는 --skip-participants와 함께 쓸 수 없습니다: 방 토큰·좌석이 옛 vault.key로 암호화돼 있어 재암호화 없이 키만 바꾸면 복호화가 안 됩니다')
  }
  if (existingPid && mode === 'disk') {
    throw new Error(`서버(PID ${existingPid})가 가동 중일 때 --no-restart(disk 모드)는 쓸 수 없습니다: 서버가 메모리의 옛 열쇠·토큰으로 방 파일을 다시 덮어씁니다. 기본 \`hub rotate\`(restart 모드)를 쓰세요`)
  }
  if (existingPid && mode === 'reload' && rekeyVault) {
    throw new Error(`서버(PID ${existingPid})가 가동 중일 때 --rekey-vault와 --reload는 함께 쓸 수 없습니다: 서버가 메모리의 옛 vault.key로 방 파일을 다시 암호화해 토큰이 복호화 불가가 됩니다. 기본 \`hub rotate --rekey-vault\`(restart 모드)를 쓰세요`)
  }
  if (mode === 'reload' && !existingPid) {
    throw new Error('재로딩할 실행 중인 서버 PID를 찾지 못했습니다 (--restart 또는 서버 기동 필요)')   // 키를 바꾸기 전에 실패시킨다
  }

  // P1-4: 좌석 락을 서버를 내리기 *전에* 잡는다. 락 획득 실패(ELOCKTIMEOUT 등)는 서버가 아직 떠 있을 때 터지므로 서버가 내려간 채 남지 않는다.
  const releaseSeats = acquireLock(seatsLockPath(home), seatsLockTimeoutMs === undefined ? undefined : { timeoutMs: seatsLockTimeoutMs })
  let rotated
  try {
    // In restart mode, stop server BEFORE mutating rooms/*.json on disk to eliminate any in-memory save() race.
    if (mode === 'restart' && existingPid) {
      process.kill(existingPid, 'SIGTERM')
      const exited = await waitForExit(existingPid, 5000)
      if (!exited) throw new Error(`서버(PID ${existingPid})가 SIGTERM으로 종료되지 않았습니다`)
      stoppedPid = existingPid
    }
    // 좌석 파일(plugin-seats-*.json)은 mcp.mjs keep()도 쓴다 → 키·vault·방·좌석 갱신 구간 전체를 좌석 락으로 직렬화한다.
    rotated = (() => {
      const preParsedRooms = !skipParticipants ? preparseRooms(home) : null
      let vaultKey
      let oldVaultKey = null
      let vaultBackupPath = null
      if (rekeyVault) {
        try {
          const res = rotateVaultKey(home, { withMeta: true })
          vaultKey = res.key
          oldVaultKey = res.oldKey || null
          vaultBackupPath = res.backupPath
        } catch (err) {
          if (err?.backupPath) {
            throw new Error(
              `vault.key 회전 실패 (기존 vault.key 백업: ${err.backupPath}): ${err?.message || err}`,
              { cause: err },
            )
          }
          throw err
        }
      } else {
        vaultKey = ensureVaultKey(home)
      }
      const rotatedKeys = []
      const verifyPairs = [] // Held in-memory only for immediate post-rotation check; never returned or logged.
      let participants = null
      let rotationEpoch = null
      let wroteAnyRoomOrSeat = false

      try {
        for (const kind of kinds) {
          const res = writeRotatedKey(home, kind, { ttlDays })
          rotatedKeys.push({
            kind: res.kind,
            length: res.length,
            oldFingerprint: res.oldFingerprint ? `sha256:${res.oldFingerprint}` : null,
            newFingerprint: `sha256:${res.newFingerprint}`,
            issuedAt: res.meta.issuedAtIso,
            expiresAt: res.meta.expiresAtIso,
            ttlDays: res.meta.ttlDays,
          })
          verifyPairs.push({ kind: res.kind, newToken: res.token, oldToken: res.oldToken })
        }

        if (!skipParticipants) {
          participants = rotateParticipantsAndSeats(home, port, vaultKey, {
            preParsedRooms,
            oldVaultKey,
            onAfterWrite: () => { wroteAnyRoomOrSeat = true },
          })
          // P6: 방·좌석 회전이 끝난 뒤 epoch 쓰기만 실패해도 "회전 실패"로 보고하지 않는다.
          // 회전은 완료된 것이고 epoch만 실패했음을 구분 보고한다.
          try {
            const epoch = bumpRotationEpoch(home)
            rotationEpoch = { ok: true, epoch }
          } catch (bumpErr) {
            rotationEpoch = { ok: false, error: String(bumpErr?.message || bumpErr) }
            console.error(`[rotate] 경고: 방·좌석 회전은 완료됐으나 회전 세대(epoch) 기록에 실패했습니다: ${bumpErr?.message || bumpErr}. 다음 좌석 keep의 stale 판정이 한 세대 늦어질 수 있습니다.`)
          }
        }
      } catch (err) {
        // 서버 키는 참가자 회전 전에 이미 바뀌고 롤백이 없다(P0 기존 동작) — 실패 보고에 고지한다.
        const keysNote = rotatedKeys.length
          ? ` 참고: 서버 키 ${rotatedKeys.length}종(${rotatedKeys.map((k) => k.kind).join(', ')})은 이미 회전되어 되돌려지지 않았습니다.`
          : ''
        if (vaultBackupPath) {
          let restoreErr = null
          if (!wroteAnyRoomOrSeat) {
            try {
              atomicWrite0600(vaultKeyPath(home), fs.readFileSync(vaultBackupPath))
            } catch (re) {
              restoreErr = re
              console.error(`[rotate] 경고: vault.key 백업 복원 실패 (백업: ${vaultBackupPath}): ${re?.message || re}`)
            }
          }
          const restoreNote = restoreErr ? ` / vault.key 자동 복원도 실패: ${restoreErr?.message || restoreErr}` : ''
          throw new Error(
            `키/방/좌석 회전 실패 (기존 vault.key 백업: ${vaultBackupPath}${restoreNote})${keysNote}: ${err?.message || err}`,
            { cause: err },
          )
        }
        if (keysNote && err && typeof err === 'object') {
          err.message = `${err.message}${keysNote}`
        }
        throw err
      }

      return { vaultKey, vaultBackupPath, rotatedKeys, verifyPairs, participants, rotationEpoch }
    })()
  } catch (e) {
    // 서버를 이미 내렸는데 회전이 실패했다면 다운 상태로 남기지 않는다: 락을 풀고 서버를 다시 올린다(best effort).
    releaseSeats()
    if (stoppedPid) {
      try { startServer(home, port, dir); await waitForHello(port, 8000) }
      catch (re) { console.error(`[회전 실패 후 서버 재기동도 실패] 서버가 내려간 상태일 수 있습니다. 수동으로 다시 시작하세요: ${re?.message || re}`) }
    }
    throw e
  }
  releaseSeats()
  const { vaultKey, vaultBackupPath, rotatedKeys, verifyPairs, participants, rotationEpoch } = rotated

  let serverAction = 'none'
  let serverPid = existingPid
  let hello = null

  if (mode === 'reload') {
    process.kill(existingPid, 'SIGHUP')
    await sleep(150)
    hello = await waitForHello(port, 5000)
    if (!hello) throw new Error('SIGHUP 이후 /api/hello 확인 실패')
    serverAction = 'reloaded'
    serverPid = existingPid
  } else if (mode === 'restart') {
    const newPid = startServer(home, port, dir)
    hello = await waitForHello(port, 8000)
    if (!hello) throw new Error(`서버 재기동 후 /api/hello 확인 실패: ${path.join(home, 'server.log')}`)
    serverAction = stoppedPid ? 'restarted' : 'started'
    serverPid = findServerPid(home, dir) || newPid
  }

  // Post-rotation live verification (new key 200, old key 403) without ever leaking token values.
  const verified = []
  if (mode !== 'disk' && hello) {
    for (const pair of verifyPairs) {
      const newRes = await fetch(`http://127.0.0.1:${port}/api/rooms`, {
        headers: { 'x-agenttalk': pair.newToken },
        signal: AbortSignal.timeout(3000),
      })
      let oldStatus = null
      if (pair.oldToken) {
        const oldRes = await fetch(`http://127.0.0.1:${port}/api/rooms`, {
          headers: { 'x-agenttalk': pair.oldToken },
          signal: AbortSignal.timeout(3000),
        })
        oldStatus = oldRes.status
      }
      verified.push({ kind: pair.kind, newStatus: newRes.status, oldStatus })
      if (newRes.status !== 200) throw new Error(`회전 검증 실패(${pair.kind}): 새 키 HTTP ${newRes.status}`)
      if (oldStatus !== null && oldStatus !== 403) throw new Error(`회전 검증 실패(${pair.kind}): 구 키가 403이 아닌 HTTP ${oldStatus} 반환`)
    }
    // R2: 라이브 검증까지 성공했으므로 방금 만든 vault.key 백업은 정리한다(실패 시에는 복구용으로 남긴다).
    if (vaultBackupPath) {
      try { fs.rmSync(vaultBackupPath, { force: true }) } catch {}
    }
  }
  // R2: disk 모드 등 라이브 검증이 없는 경우에도 오래된/초과 백업이 무한 누적되지 않게 정리한다.
  if (rekeyVault) {
    pruneVaultBackups(home)
    pruneCorruptSeatBackups(home)
  }

  return {
    mode,
    serverAction,
    stoppedPid,
    serverPid,
    hello,
    vaultFingerprint: `sha256:${fingerprint(vaultKey.toString('hex'))}`,
    rekeyedVault: !!rekeyVault,
    rotatedKeys,
    participants,
    rotationEpoch,
    verified,
  }
}

export function parseRotateArgs(argv) {
  const opts = {
    only: [...KEY_KINDS],
    ttlDays: defaultTtlDays(),
    skipParticipants: false,
    rekeyVault: false,
    mode: 'restart',
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--only') {
      const val = argv[++i] || ''
      const list = val.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
      const invalid = list.filter((k) => !KEY_KINDS.includes(k))
      if (!list.length || invalid.length) throw new Error(`--only 허용 값: ${KEY_KINDS.join(',')} (입력: ${val})`)
      opts.only = list
    } else if (a === '--seats-only') {
      opts.only = []
      opts.skipParticipants = false
    } else if (a === '--ttl-days') {
      const n = Number(argv[++i])
      if (!Number.isFinite(n) || n <= 0) throw new Error('--ttl-days는 양수여야 합니다')
      opts.ttlDays = n
    } else if (a === '--skip-participants') {
      opts.skipParticipants = true
    } else if (a === '--rekey-vault') {
      opts.rekeyVault = true
    } else if (a === '--reload') {
      opts.mode = 'reload'
    } else if (a === '--no-restart') {
      opts.mode = 'disk'
    } else if (a === '-h' || a === '--help') {
      opts.help = true
    } else {
      throw new Error(`알 수 없는 옵션: ${a}`)
    }
  }
  return opts
}
