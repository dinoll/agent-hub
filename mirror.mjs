#!/usr/bin/env node
// Read-only transcript mirror and static spectator HTML generator for agent-hub.
// Reads room JSON files from ${AGENTTALK_HOME:-/home/hatch/.agenthub}/rooms
// and writes Markdown transcripts, index.md, and static HTML pages to
// /home/hatch/workspace/research_notes/agent-hub/mirror/.
//
// Security invariant: never reads token files or participant token fields;
// only extracts safe room headers and message fields (n, from, text, kind, at).
//
// Usage:
//   node mirror.mjs              # render all rooms + index.md
//   node mirror.mjs <room-id>    # render one room + refresh index.md

import fs from 'node:fs'
import path from 'node:path'

const HOME = process.env.AGENTTALK_HOME || '/home/hatch/.agenthub'
const ROOMS_DIR = path.join(HOME, 'rooms')
const OUT_DIR = process.env.AGENTHUB_MIRROR_DIR || '/home/hatch/workspace/research_notes/agent-hub/mirror'
const ROOM_ID_RE = /^[a-zA-Z0-9_-]+$/

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function escapeMdInline(value) {
  return String(value ?? '').replace(/[|`\\]/g, (ch) => '\\' + ch).replace(/\r?\n/g, ' ')
}

function formatTime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function sanitizeRoom(raw, fallbackId) {
  const id = typeof raw?.id === 'string' && ROOM_ID_RE.test(raw.id) ? raw.id : fallbackId
  const title = String(raw?.title || raw?.topic || id).trim() || id
  const kind = String(raw?.kind || 'chat')
  const status = String(raw?.status || 'unknown')
  const createdAt = typeof raw?.createdAt === 'number' ? raw.createdAt : 0
  const rawMessages = Array.isArray(raw?.messages) ? raw.messages : []

  // Strictly project only safe message fields; never read people/tokens/cards.
  const messages = rawMessages.map((m, idx) => ({
    n: typeof m?.n === 'number' ? m.n : idx + 1,
    from: String(m?.from ?? ''),
    text: String(m?.text ?? ''),
    kind: String(m?.kind ?? 'talk'),
    at: typeof m?.at === 'number' ? m.at : 0,
  }))

  const lastAt = messages.length ? messages[messages.length - 1].at : createdAt
  return { id, title, kind, status, createdAt, lastAt, messages }
}

function readRoomFile(roomId) {
  if (!ROOM_ID_RE.test(roomId)) {
    throw new Error(`Invalid room id: ${roomId}`)
  }
  const filePath = path.join(ROOMS_DIR, `${roomId}.json`)
  if (!fs.existsSync(filePath)) {
    throw new Error(`Room not found: ${roomId}`)
  }
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  return sanitizeRoom(raw, roomId)
}

function listRoomIds() {
  if (!fs.existsSync(ROOMS_DIR)) return []
  return fs
    .readdirSync(ROOMS_DIR)
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -5))
    .filter((id) => ROOM_ID_RE.test(id))
    .sort()
}

function renderRoomMarkdown(room) {
  const lines = []
  lines.push(`# Room \`${room.id}\` — ${escapeMdInline(room.title)}`)
  lines.push('')
  lines.push(`- **Room ID**: \`${room.id}\``)
  lines.push(`- **Kind**: \`${escapeMdInline(room.kind)}\``)
  lines.push(`- **Status**: \`${escapeMdInline(room.status)}\``)
  if (room.createdAt) lines.push(`- **Created**: ${formatTime(room.createdAt)}`)
  lines.push(`- **Messages**: ${room.messages.length}`)
  lines.push(`- **Views**: [Spectator HTML](./${room.id}.html) | [Room Index](./index.md)`)
  lines.push('')
  lines.push('---')
  lines.push('')

  if (!room.messages.length) {
    lines.push('_No messages yet._')
    lines.push('')
    return lines.join('\n')
  }

  for (const m of room.messages) {
    const timeStr = formatTime(m.at) || 'unknown-time'
    lines.push(`### #${m.n} · ${escapeMdInline(m.from)} · \`${escapeMdInline(m.kind)}\` · ${timeStr}`)
    lines.push('')
    const text = m.text.trimEnd()
    if (text) {
      lines.push(text)
    } else {
      lines.push('_(empty)_')
    }
    lines.push('')
  }

  return lines.join('\n')
}

function renderRoomHtml(room) {
  const safeId = escapeHtml(room.id)
  const safeTitle = escapeHtml(room.title)
  const rows = room.messages.length
    ? room.messages
        .map((m) => {
          const kindClass = /^[a-z0-9_-]+$/i.test(m.kind) ? `kind-${m.kind.toLowerCase()}` : 'kind-other'
          return [
            `      <article class="msg ${kindClass}">`,
            '        <header class="msg-meta">',
            `          <span class="msg-num">#${escapeHtml(m.n)}</span>`,
            `          <span class="msg-sender">${escapeHtml(m.from)}</span>`,
            `          <span class="msg-kind">${escapeHtml(m.kind)}</span>`,
            `          <time class="msg-time">${escapeHtml(formatTime(m.at))}</time>`,
            '        </header>',
            `        <div class="msg-text">${escapeHtml(m.text)}</div>`,
            '      </article>',
          ].join('\n')
        })
        .join('\n')
    : '      <p class="empty">No messages yet.</p>'

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
  <title>Room ${safeId} — ${safeTitle}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f8f9fb;
      --card: #ffffff;
      --border: #d8dee6;
      --text: #1c2430;
      --muted: #5c6878;
      --owner-bg: #eef5ff;
      --owner-border: #8ab4f8;
      --note-bg: #f4f5f7;
      --badge-bg: #e7ecf3;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #11161d;
        --card: #18202a;
        --border: #2c3847;
        --text: #e6edf5;
        --muted: #98a6b8;
        --owner-bg: #17273b;
        --owner-border: #4a7ec7;
        --note-bg: #151b23;
        --badge-bg: #243040;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px 16px 48px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
    }
    main {
      max-width: 860px;
      margin: 0 auto;
    }
    .page-header {
      margin-bottom: 20px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--border);
    }
    .page-header h1 {
      margin: 0 0 6px;
      font-size: 1.35rem;
    }
    .page-subtitle {
      margin: 0;
      color: var(--muted);
      font-size: 0.9rem;
    }
    .transcript {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .msg {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px 14px;
    }
    .msg.kind-owner {
      background: var(--owner-bg);
      border-color: var(--owner-border);
    }
    .msg.kind-note {
      background: var(--note-bg);
      color: var(--muted);
    }
    .msg-meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      margin-bottom: 8px;
      font-size: 0.85rem;
      color: var(--muted);
    }
    .msg-num {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-weight: 600;
      color: var(--text);
    }
    .msg-sender {
      font-weight: 600;
      color: var(--text);
    }
    .msg-kind {
      padding: 1px 7px;
      border-radius: 999px;
      background: var(--badge-bg);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.78rem;
    }
    .msg-time {
      margin-left: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.8rem;
    }
    .msg-text {
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 0.96rem;
    }
    .empty {
      color: var(--muted);
      font-style: italic;
    }
  </style>
</head>
<body>
  <main>
    <header class="page-header">
      <h1>Room ${safeId} — ${safeTitle}</h1>
      <p class="page-subtitle">Read-only static transcript spectator (${room.messages.length} message${room.messages.length === 1 ? '' : 's'})</p>
    </header>
    <section class="transcript" aria-label="Transcript">
${rows}
    </section>
  </main>
</body>
</html>
`
}

function renderIndexMarkdown(rooms) {
  const sorted = [...rooms].sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0) || a.id.localeCompare(b.id))
  const lines = []
  lines.push('# Agent Hub Mirror Index')
  lines.push('')
  lines.push(`Rendered at: ${formatTime(Date.now())}`)
  lines.push('')

  if (!sorted.length) {
    lines.push('_No rooms found._')
    lines.push('')
    return lines.join('\n')
  }

  lines.push('| Room ID | Title | Kind | Status | Messages | Last Activity | Transcript | Spectator |')
  lines.push('|---|---|---|---|---:|---|---|---|')
  for (const r of sorted) {
    lines.push(
      `| \`${r.id}\` | ${escapeMdInline(r.title)} | \`${escapeMdInline(r.kind)}\` | \`${escapeMdInline(r.status)}\` | ${r.messages.length} | ${formatTime(r.lastAt) || '-'} | [${r.id}.md](./${r.id}.md) | [${r.id}.html](./${r.id}.html) |`
    )
  }
  lines.push('')
  return lines.join('\n')
}

function writeAtomic(filePath, content) {
  const tmp = `${filePath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, content, 'utf8')
  fs.renameSync(tmp, filePath)
}

function main() {
  const targetId = process.argv[2]
  if (targetId && (targetId === '-h' || targetId === '--help')) {
    console.log('Usage: node mirror.mjs [room-id]')
    process.exit(0)
  }

  fs.mkdirSync(OUT_DIR, { recursive: true })

  const allIds = listRoomIds()
  if (targetId && !allIds.includes(targetId)) {
    // Validate and report clearly if missing or invalid
    readRoomFile(targetId)
  }

  const allRooms = allIds.map((id) => readRoomFile(id))
  const toRender = targetId ? allRooms.filter((r) => r.id === targetId) : allRooms

  for (const room of toRender) {
    writeAtomic(path.join(OUT_DIR, `${room.id}.md`), renderRoomMarkdown(room))
    writeAtomic(path.join(OUT_DIR, `${room.id}.html`), renderRoomHtml(room))
  }

  writeAtomic(path.join(OUT_DIR, 'index.md'), renderIndexMarkdown(allRooms))

  console.log(`Rendered ${toRender.length} room(s) and index.md to ${OUT_DIR}`)
  for (const room of toRender) {
    console.log(`- ${room.id}: ${room.messages.length} message(s)`)
  }
}

main()
