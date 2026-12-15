import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { cardOf, doneActionOf } from '../pickle-bridge.mjs'

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aigit-cards-test-'))

async function startServer() {
  const home = tmpDir()
  const port = 49300 + Math.floor(Math.random() * 400)
  const srv = spawn(process.execPath, [path.resolve(import.meta.dirname, '..', 'server.mjs')], {
    env: { ...process.env, AGENTTALK_HOME: home, AGENTTALK_PORT: String(port), AGENTTALK_NO_OFFICE: '1' },
    stdio: 'ignore',
  })
  let tok = ''
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100))
    try {
      tok = fs.readFileSync(path.join(home, 'owner.token'), 'utf8').trim()
      const h = await fetch(`http://127.0.0.1:${port}/api/hello`)
      if (h.ok && tok) break
    } catch {}
  }
  assert.ok(tok, 'server started')
  const req = async (method, p, { token = tok, body } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: { 'x-agenttalk': token, 'content-type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    return { status: r.status, json: await r.json().catch(() => ({})) }
  }
  const stop = async () => {
    srv.kill('SIGTERM')
    if (srv.exitCode === null) await new Promise((r) => srv.once('close', r))
    fs.rmSync(home, { recursive: true, force: true })
  }
  return { home, port, tok, req, stop }
}

test('connection, connections, payment_card, suggestions cards roundtrip and empty stub is ignored', async () => {
  const s = await startServer()
  try {
    // Ping /api/pickle so server sees pickle bridge online
    await s.req('GET', '/api/pickle')
    // Open a chat room with a Pickle seat
    const created = await s.req('POST', '/api/rooms', {
      body: { kind: 'chat', title: '제로', who: [{ machine: 'pickle', key: 'pickle:피클 - 피클' }] },
    })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    const rid = created.json.id
    const pkSeats = await s.req('GET', '/api/pickle')
    const seat = pkSeats.json.seats.find((x) => x.room === rid)
    assert.ok(seat, 'pickle seat exists')
    const ptok = seat.code.split('.').slice(2).join('.')

    // 1) connection card (Gmail OAuth)
    const c1 = await s.req('POST', `/api/rooms/${rid}/card`, {
      token: ptok,
      body: { id: 'pk-conn-1', rid: 'req-conn-1', kind: 'connection', source: 'gmail', label: 'Gmail', label_ko: 'Gmail', auth_kind: 'oauth', state: 'pending' },
    })
    assert.equal(c1.status, 200)

    // 2) connections card (multiple services)
    const c2 = await s.req('POST', `/api/rooms/${rid}/card`, {
      token: ptok,
      body: {
        id: 'pk-conns-1',
        rid: 'req-conns-1',
        kind: 'connections',
        sources: [
          { source: 'gmail', label: 'Gmail', label_ko: 'Gmail', auth_kind: 'oauth' },
          { source: 'google-calendar', label: 'Google Calendar', label_ko: '구글 캘린더', auth_kind: 'oauth' },
        ],
        state: 'pending',
      },
    })
    assert.equal(c2.status, 200)

    // 3) payment_card card
    const c3 = await s.req('POST', `/api/rooms/${rid}/card`, {
      token: ptok,
      body: { id: 'pk-pay-1', rid: 'req-pay-1', kind: 'payment_card', state: 'pending' },
    })
    assert.equal(c3.status, 200)

    // 4) suggestions card
    const c4 = await s.req('POST', `/api/rooms/${rid}/card`, {
      token: ptok,
      body: {
        id: 'pk-sug-1',
        rid: 'req-sug-1',
        kind: 'suggestions',
        options: [{ id: 's1', label: '일정 정리해 줘', emoji: '📅' }],
        state: 'pending',
      },
    })
    assert.equal(c4.status, 200)

    // 5) Empty state-only stub AND empty-sources stub for unknown card ids must NOT create ghost cards
    const ghost = await s.req('POST', `/api/rooms/${rid}/card`, {
      token: ptok,
      body: { id: 'pk-never-posted', kind: 'card', state: 'answered' },
    })
    assert.equal(ghost.status, 200)
    const ghost2 = await s.req('POST', `/api/rooms/${rid}/card`, {
      token: ptok,
      body: { id: 'pk-empty-sources', kind: 'card', sources: [null, {}], state: 'pending' },
    })
    assert.equal(ghost2.status, 200)

    // 6) sources array is capped at 20 and filters empty items
    const many = Array.from({ length: 25 }, (_, i) => ({ source: `svc-${i}`, label: `Svc ${i}` }))
    const c5 = await s.req('POST', `/api/rooms/${rid}/card`, {
      token: ptok,
      body: { id: 'pk-conns-cap', rid: 'req-cap', kind: 'connections', sources: [{}, ...many], state: 'pending' },
    })
    assert.equal(c5.status, 200)

    // Answer connection card (done), then Pickle confirms connected -> clears transient note
    const ansConn = await s.req('POST', `/api/rooms/${rid}/answer`, {
      body: { card: 'pk-conn-1', action: 'done' },
    })
    assert.equal(ansConn.status, 200)
    const upd = await s.req('POST', `/api/rooms/${rid}/card`, {
      token: ptok,
      body: { id: 'pk-conn-1', kind: 'card', state: 'connected' },
    })
    assert.equal(upd.status, 200)

    // Answer payment_card (done), then Pickle confirms saved -> clears transient note
    const ansPay = await s.req('POST', `/api/rooms/${rid}/answer`, {
      body: { card: 'pk-pay-1', action: 'done' },
    })
    assert.equal(ansPay.status, 200)
    const updPay = await s.req('POST', `/api/rooms/${rid}/card`, {
      token: ptok,
      body: { id: 'pk-pay-1', kind: 'card', state: 'saved' },
    })
    assert.equal(updPay.status, 200)

    // Dismiss suggestions card via /answer, then Pickle confirms dismissed -> clears transient note
    const dis = await s.req('POST', `/api/rooms/${rid}/answer`, {
      body: { card: 'pk-sug-1', action: 'dismiss' },
    })
    assert.equal(dis.status, 200)
    const updSug = await s.req('POST', `/api/rooms/${rid}/card`, {
      token: ptok,
      body: { id: 'pk-sug-1', kind: 'card', state: 'dismissed' },
    })
    assert.equal(updSug.status, 200)

    const room = await s.req('GET', `/api/rooms/${rid}`)
    const cards = room.json.messages.filter((m) => m.kind === 'card').map((m) => m.card)
    assert.equal(cards.length, 5)
    assert.equal(cards.find((x) => x.id === 'pk-never-posted'), undefined)
    assert.equal(cards.find((x) => x.id === 'pk-empty-sources'), undefined)

    const conn = cards.find((x) => x.id === 'pk-conn-1')
    assert.equal(conn.kind, 'connection')
    assert.equal(conn.source, 'gmail')
    assert.equal(conn.label, 'Gmail')
    assert.equal(conn.state, 'connected')
    assert.equal(conn.note, undefined)

    const pay = cards.find((x) => x.id === 'pk-pay-1')
    assert.equal(pay.state, 'saved')
    assert.equal(pay.note, undefined)

    const sug = cards.find((x) => x.id === 'pk-sug-1')
    assert.equal(sug.state, 'dismissed')
    assert.equal(sug.note, undefined)

    const conns = cards.find((x) => x.id === 'pk-conns-1')
    assert.equal(conns.sources.length, 2)
    assert.equal(conns.sources[1].label_ko, '구글 캘린더')

    const capped = cards.find((x) => x.id === 'pk-conns-cap')
    assert.equal(capped.sources.length, 19) // first element {} dropped after slice(0, 20)

    const poll = await s.req('GET', '/api/pickle')
    assert.equal(poll.json.answers.length, 3)
    assert.equal(poll.json.answers[0].action, 'done')
    assert.equal(poll.json.answers[1].action, 'done')
    assert.equal(poll.json.answers[2].action, 'dismiss')
  } finally {
    await s.stop()
  }
})

test('pickle-bridge cardOf null-safety, unknown-kind fallback, and doneActionOf mapping', () => {
  assert.equal(doneActionOf('connection'), 'connected')
  assert.equal(doneActionOf('connections'), 'connected')
  assert.equal(doneActionOf('payment_card'), 'saved')
  assert.equal(doneActionOf('browser'), 'done')

  const unknown = cardOf({ id: 'u1', request: { kind: 'future_widget', title: 'New' } })
  assert.equal(unknown.kind, 'card')
  assert.equal(unknown.title, 'New')

  const sug = cardOf({
    id: 's1',
    request: {
      kind: 'suggestions',
      options: [null, 'bad', { id: 'o1', label: '요약', emoji: '✨' }, { id: 'o2', label: '번역' }],
    },
  })
  assert.equal(sug.kind, 'suggestions')
  assert.deepEqual(sug.options, [
    { id: 'o1', label: '요약', emoji: '✨' },
    { id: 'o2', label: '번역' },
  ])

  const conns = cardOf({
    id: 'c1',
    request: {
      kind: 'connections',
      sources: [null, { source: 'gmail', label: 'Gmail', label_ko: 'Gmail', auth_kind: 'oauth' }],
    },
  })
  assert.equal(conns.sources.length, 1)
  assert.equal(conns.sources[0].source, 'gmail')
})
