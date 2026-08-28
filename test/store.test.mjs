// node --test
//
// Regressions for the two review findings, plus the rule for which channels a
// schedule may target. Both review bugs were cases where one bad input broke
// everything *after* it, so those tests check the state the process is left in,
// not just the one call's return value.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { EventEmitter } from 'node:events'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readBody, serialWriter, postableChannels, MAX_BODY_BYTES } from '../store.mjs'

// A stand-in for an http request: the point is to emit `end` *ourselves*, so a
// throw escaping the listener surfaces here as a synchronous throw out of
// `emit` rather than as a rejection — which is precisely the bug.
class FakeReq extends EventEmitter {
  constructor() {
    super()
    this.destroyed = false
    this.paused = false
  }
  pause() {
    this.paused = true
  }
  destroy() {
    this.destroyed = true
    this.emit('close')
  }
}

// ------------------------------------------------------------- readBody

test('a malformed body rejects instead of throwing out of the end listener', async () => {
  const req = new FakeReq()
  const p = readBody(req)
  req.emit('data', '{ not json')
  // If the parse throws inside the listener it comes back out of this emit and
  // fails the test here — as an uncaughtException it would have killed node.
  assert.doesNotThrow(() => req.emit('end'))
  await assert.rejects(p, /malformed JSON body/)
})

test('an empty body is an empty object, not a parse error', async () => {
  const req = new FakeReq()
  const p = readBody(req)
  req.emit('end')
  assert.deepEqual(await p, {})
})

test('a well-formed body still parses', async () => {
  const req = new FakeReq()
  const p = readBody(req)
  req.emit('data', '{"id":"abc",')
  req.emit('data', '"enabled":true}')
  req.emit('end')
  assert.deepEqual(await p, { id: 'abc', enabled: true })
})

test('an over-large body rejects, stops buffering, and flags itself', async () => {
  const req = new FakeReq()
  const p = readBody(req, { limit: 100 })
  req.emit('data', 'x'.repeat(101))
  const err = await p.then(() => null, (e) => e)
  assert.match(String(err.message), /body too large/)
  // Rejecting alone leaves the sender streaming into a promise nobody is
  // waiting on any more. Pausing stops the data events and pushes TCP
  // backpressure back at them, which is what actually caps the memory.
  assert.equal(req.paused, true, 'request stream should be paused')
  // The route needs to tell this apart from a parse error so it can answer 413
  // and destroy the socket *after* the response is written.
  assert.equal(err.tooLarge, true)
})

test('a rejected body settles once — later events cannot resolve it', async () => {
  const req = new FakeReq()
  const p = readBody(req, { limit: 10 })
  req.emit('data', 'x'.repeat(11))
  await assert.rejects(p, /body too large/)
  // A paused stream can still deliver what was already in flight; the promise
  // is settled, and a second settle attempt must be a no-op, not a throw.
  assert.doesNotThrow(() => req.emit('data', 'more'))
  assert.doesNotThrow(() => req.emit('end'))
})

test('the default limit is the documented one', () => {
  assert.equal(MAX_BODY_BYTES, 1e6)
})

// Real round trips. The unit tests above prove the promise contract; these
// prove what a caller actually gets back, from a process that is still up.
// The handler is server.mjs's error branch, verbatim.
function testServer(limit) {
  return createServer(async (req, res) => {
    try {
      const body = await readBody(req, limit ? { limit } : {})
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, body }))
    } catch (err) {
      if (err.tooLarge) {
        res.writeHead(413, { 'content-type': 'application/json', connection: 'close' })
        return res.end(JSON.stringify({ error: 'body too large' }), () => req.destroy())
      }
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: String(err.message ?? err) }))
    }
  })
}

const listen = async (server) => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return `http://127.0.0.1:${server.address().port}`
}

test('over http, a malformed POST is a 400 and the server keeps serving', async () => {
  const server = testServer()
  const base = await listen(server)
  try {
    const bad = await fetch(`${base}/`, { method: 'POST', body: '{ not json' })
    assert.equal(bad.status, 400)
    assert.match((await bad.json()).error, /malformed JSON body/)

    // Still alive and still correct — the whole point of the fix.
    const good = await fetch(`${base}/`, { method: 'POST', body: '{"id":"abc"}' })
    assert.equal(good.status, 200)
    assert.deepEqual((await good.json()).body, { id: 'abc' })
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test('over http, an over-large POST gets a real 413 — not a dropped connection', async () => {
  // Destroying the request the moment the limit trips is what the first cut
  // did, and the sender then saw no status at all. Answering first and
  // destroying in the `end` callback is what makes 413 actually arrive.
  const server = testServer(1000)
  const base = await listen(server)
  try {
    const big = await fetch(`${base}/`, { method: 'POST', body: 'x'.repeat(50_000) })
    assert.equal(big.status, 413)
    assert.match((await big.json()).error, /body too large/)

    const good = await fetch(`${base}/`, { method: 'POST', body: '{"still":"serving"}' })
    assert.equal(good.status, 200)
    assert.deepEqual((await good.json()).body, { still: 'serving' })
  } finally {
    await new Promise((r) => server.close(r))
  }
})

// --------------------------------------------------------- serialWriter

test('writes run one at a time, in order', async () => {
  const log = []
  const save = serialWriter(async (n) => {
    log.push(`start ${n}`)
    await new Promise((r) => setTimeout(r, 5 - n)) // later calls are quicker
    log.push(`end ${n}`)
  })
  await Promise.all([save(0), save(1), save(2)])
  assert.deepEqual(log, ['start 0', 'end 0', 'start 1', 'end 1', 'start 2', 'end 2'])
})

test('a failed write rejects for its own caller only', async () => {
  let n = 0
  const save = serialWriter(async () => {
    n++
    if (n === 1) throw new Error('ENOSPC')
    return n
  })
  await assert.rejects(save(), /ENOSPC/)
  assert.equal(await save(), 2) // the caller after it is unaffected
})

test('a failed write does not poison the queue — the next save still runs', async () => {
  // The regression: with `writing = writing.then(...)`, one rejection leaves
  // the chain permanently rejected, so every later `.then` skips its callback.
  // The write below would never be *called* again, and nothing would reach disk
  // for the life of the process while the UI carried on looking fine.
  const calls = []
  let fail = true
  const save = serialWriter(async (tag) => {
    calls.push(tag)
    if (fail) throw new Error('transient FS error')
  })

  await assert.rejects(save('first'), /transient FS error/)
  fail = false
  await save('second')
  await save('third')

  assert.deepEqual(calls, ['first', 'second', 'third'], 'every save must reach the writer')
})

test('several consecutive failures still leave the queue usable', async () => {
  const calls = []
  let fail = true
  const save = serialWriter(async (tag) => {
    calls.push(tag)
    if (fail) throw new Error('nope')
  })
  for (const tag of ['a', 'b', 'c']) await assert.rejects(save(tag), /nope/)
  fail = false
  await save('d')
  assert.deepEqual(calls, ['a', 'b', 'c', 'd'])
})

test('end to end: a failed write, then a real one that lands on disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'flow-scheduler-test-'))
  const file = join(dir, 'schedules.json')
  try {
    let state = [{ id: 'one' }]
    let broken = true
    const save = serialWriter(async () => {
      if (broken) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      const { writeFile, rename } = await import('node:fs/promises')
      const tmp = `${file}.tmp`
      await writeFile(tmp, JSON.stringify(state, null, 2))
      await rename(tmp, file)
    })

    await assert.rejects(save(), /ENOSPC/)
    broken = false
    state = [{ id: 'one' }, { id: 'two' }]
    await save()

    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [{ id: 'one' }, { id: 'two' }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ------------------------------------------------------ postableChannels

const chan = (o) => ({ kind: 'standard', archivedAt: null, isPrivate: false, isMember: false, ...o })

test('every public channel is schedulable, invited or not', () => {
  // The rule this replaced was members-only. It was wrong: the server auto-joins
  // on the first post to a public channel, so the restriction only cost an
  // invite per channel.
  const out = postableChannels([
    chan({ id: '1', name: 'general', isMember: true }),
    chan({ id: '2', name: 'random', isMember: false }),
  ])
  assert.deepEqual(out.map((c) => c.name), ['general', 'random'])
  assert.deepEqual(out.map((c) => c.isMember), [true, false])
})

test('a private channel is schedulable only once the bot is invited', () => {
  // Here the membership check is real — `requireChannelAccess` 404s a private
  // channel to a non-member, so offering it would build a schedule that fails.
  const out = postableChannels([
    chan({ id: '1', name: 'leadership', isPrivate: true, isMember: false }),
    chan({ id: '2', name: 'incident-42', isPrivate: true, isMember: true }),
  ])
  assert.deepEqual(out.map((c) => c.name), ['incident-42'])
  assert.equal(out[0].isPrivate, true)
})

test('DMs, archived channels and nameless rows never appear', () => {
  const out = postableChannels([
    chan({ id: '1', name: null, kind: 'dm', isMember: true }),
    chan({ id: '2', name: null, kind: 'group_dm', isMember: true }),
    chan({ id: '3', name: 'old-project', archivedAt: '2026-01-01T00:00:00Z', isMember: true }),
    chan({ id: '4', name: null, isMember: true }), // standard but unnamed
    chan({ id: '5', name: 'keepers' }),
  ])
  assert.deepEqual(out.map((c) => c.name), ['keepers'])
})

test('the list is sorted by name and tolerates nothing at all', () => {
  const out = postableChannels([chan({ id: '1', name: 'zulu' }), chan({ id: '2', name: 'alpha' })])
  assert.deepEqual(out.map((c) => c.name), ['alpha', 'zulu'])
  assert.deepEqual(postableChannels([]), [])
  assert.deepEqual(postableChannels(undefined), [])
})
