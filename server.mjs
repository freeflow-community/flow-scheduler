// Flow scheduler — post a static message to a channel on a schedule.
//
// Zero dependencies, no build step. Two files plus the pure scheduling module:
// `server.mjs`, `index.html`, `schedule.mjs`.
//
//   FLOW_AGENT_TOKEN=... node server.mjs      → http://localhost:8790
//
// It posts as its own Flow agent member (🤖 Scheduler) over the ordinary /v1
// REST API. There is no bridge daemon behind that member — the token in this
// process's env is the whole of it.

import { createServer } from 'node:http'
import { readFile, writeFile, rename } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { nextRunAt, describe, validate } from './schedule.mjs'

const here = dirname(fileURLToPath(import.meta.url))

const PORT = Number(process.env.PORT ?? 8790)
const SERVER = (process.env.FLOW_SERVER_URL ?? 'https://app.freeflow.im').replace(/\/$/, '')
const TOKEN = process.env.FLOW_AGENT_TOKEN ?? ''
const WORKSPACE = process.env.FLOW_WORKSPACE ?? '' // slug, name or id; blank = the only one
const STORE = process.env.SCHEDULES_FILE ?? join(here, 'schedules.json')
const TICK_MS = Number(process.env.TICK_MS ?? 30_000)

// How late a due run may be and still fire. Missed runs are *skipped, never
// backfilled*: if the app was down over a boundary it re-arms silently, so a
// restart after a long outage can never flood a channel. One tick of slack is
// what stops an ordinary busy tick from dropping a run on the floor.
const GRACE_MS = Math.max(TICK_MS * 2, 60_000)

// --- Flow REST -------------------------------------------------------------

class FlowError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

async function flow(method, path, body) {
  if (!TOKEN) throw new FlowError(0, 'FLOW_AGENT_TOKEN is not set — the app has no Flow identity to post as')
  const res = await fetch(`${SERVER}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`
    try {
      const j = await res.json()
      if (j?.error?.message) detail = j.error.message
    } catch { /* non-JSON error body */ }
    throw new FlowError(res.status, detail)
  }
  return res.status === 204 ? null : res.json()
}

// The bot's own identity and workspace, resolved once — neither changes for the
// life of the process, and the channel list query needs the workspace id.
let identity = null
async function bot() {
  if (identity) return identity
  const me = await flow('GET', '/v1/me')
  const { workspaces } = await flow('GET', '/v1/me/workspaces')
  const want = WORKSPACE.toLowerCase()
  const ws = want
    ? workspaces.find((w) => [w.id, w.slug, w.name].some((v) => String(v).toLowerCase() === want))
    : workspaces[0]
  if (!ws) throw new FlowError(0, `agent is not in workspace "${WORKSPACE || '(any)'}"`)
  identity = { id: me.id, name: me.displayName, workspaceId: ws.id, workspaceName: ws.name }
  return identity
}

/**
 * The channels this bot may post to — exactly the ones it is a *member* of
 * (AC 7). The channel list also carries public channels it hasn't joined, and
 * offering those would build a schedule that 403s at fire time. Widening the
 * dropdown is therefore an invite, not a code change.
 */
let channelCache = { at: 0, list: null }
async function channels({ fresh = false } = {}) {
  if (!fresh && channelCache.list && Date.now() - channelCache.at < 30_000) return channelCache.list
  const { workspaceId } = await bot()
  const { channels: all } = await flow('GET', `/v1/workspaces/${workspaceId}/channels`)
  const list = all
    .filter((c) => c.isMember && c.kind === 'standard' && !c.archivedAt && c.name)
    .map((c) => ({ id: c.id, name: c.name, isPrivate: c.isPrivate }))
    .sort((a, b) => a.name.localeCompare(b.name))
  channelCache = { at: Date.now(), list }
  return list
}

const post = (channelId, body) =>
  flow('POST', `/v1/channels/${channelId}/messages`, { clientMsgId: randomUUID(), body: String(body).slice(0, 12_000) })

// --- store -----------------------------------------------------------------

let schedules = []

async function load() {
  try {
    schedules = JSON.parse(await readFile(STORE, 'utf8'))
    if (!Array.isArray(schedules)) throw new Error('schedules.json is not an array')
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
    schedules = []
  }
}

// Atomic: a torn write here loses every schedule, and the file is rewritten on
// every fire. Writes are chained so two concurrent saves can't interleave.
let writing = Promise.resolve()
function save() {
  const done = writing.then(async () => {
    const tmp = `${STORE}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(schedules, null, 2))
    await rename(tmp, STORE)
  })
  // The caller sees the failure; the queue doesn't inherit it. Chaining off a
  // rejected `writing` would skip every later write, silently, forever.
  writing = done.catch(() => {})
  return done
}

const find = (id) => schedules.find((s) => s.id === id)

// --- the loop --------------------------------------------------------------

async function fire(s, { manual = false, by = null } = {}) {
  try {
    const msg = await post(s.channelId, s.message)
    s.lastRunAt = new Date().toISOString()
    s.lastResult = { ok: true, messageId: msg?.id ?? null, manual, by: by?.name ?? null }
  } catch (err) {
    // A failed post is row state, not a crash: the bot may have been removed
    // from the channel, or the server may be down for a minute. The schedule
    // stays armed for its next occurrence either way (AC 6).
    s.lastRunAt = new Date().toISOString()
    s.lastResult = { ok: false, error: String(err.message ?? err), manual, by: by?.name ?? null }
  }
  return s.lastResult
}

/**
 * One pass over the schedules. Never throws: a scheduler that dies on one bad
 * row stops posting for every other row too, silently.
 */
async function tick(now = Date.now()) {
  let dirty = false
  for (const s of schedules) {
    if (!s.enabled) continue
    try {
      if (!s.nextRunAt) {
        s.nextRunAt = new Date(nextRunAt(s, now)).toISOString()
        dirty = true
        continue
      }
      const due = Date.parse(s.nextRunAt)
      if (due > now) continue

      // Due, or overdue. Either way this schedule posts **at most once** and
      // is then re-armed from now — never once per missed boundary.
      if (now - due <= GRACE_MS) await fire(s)
      else console.log(`${new Date().toISOString()} skipped ${s.id} — ${Math.round((now - due) / 60_000)}m late, not backfilling`)
      s.nextRunAt = new Date(nextRunAt(s, Date.now())).toISOString()
      dirty = true
    } catch (err) {
      s.lastResult = { ok: false, error: String(err.message ?? err) }
      s.enabled = false // an unschedulable schedule would spin the loop every tick
      s.nextRunAt = null
      dirty = true
      console.error(`disabled ${s.id}: ${err.message ?? err}`)
    }
  }
  if (dirty) await save()
}

// --- decorate for the client ----------------------------------------------

const view = (s) => ({ ...s, cadence: describe(s) })

// Behind `flow-agent-bridge app-guard` every request carries the Flow identity
// of the member who opened the artifact, and the guard strips inbound X-Flow-*
// so a client can't spoof it. Run bare on localhost the headers are absent and
// the app is anonymous — same contract as the task board.
const viewer = (req) => {
  const name = req.headers['x-flow-user-name']
  const id = req.headers['x-flow-user-id']
  if (!name && !id) return null
  return { name: name ?? null, id: id ?? null, isAgent: req.headers['x-flow-is-agent'] === 'true' }
}

const who = (v) => (v ? `${v.name ?? v.id}${v.isAgent ? ' (agent)' : ''}` : 'anonymous')

// --- http ------------------------------------------------------------------

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
}

const send = (res, code, body, type) => {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...CORS })
  res.end(body)
}
const json = (res, code, obj) => send(res, code, JSON.stringify(obj), 'application/json')

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (c) => {
      raw += c
      if (raw.length > 1e6) reject(new Error('body too large'))
    })
    // A malformed body is a 400, not a crash: this parse runs inside an event
    // handler, so a throw here escapes the promise and takes the process down.
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        reject(new Error('malformed JSON body'))
      }
    })
    req.on('error', reject)
  })

async function state(req) {
  const out = { viewer: viewer(req), schedules: schedules.map(view), now: new Date().toISOString() }
  // The channel list is the one thing here that needs Flow to be up. A bad
  // token shouldn't blank the page — the schedules are local and still readable.
  try {
    out.bot = await bot()
    out.channels = await channels()
  } catch (err) {
    out.channels = []
    out.channelsError = String(err.message ?? err)
  }
  return out
}

createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS)
      return res.end()
    }
    if (req.method === 'POST') console.log(`${new Date().toISOString()} ${path} by ${who(viewer(req))}`)

    if (path === '/api/state') return json(res, 200, await state(req))

    if (path === '/api/save' && req.method === 'POST') {
      const body = await readBody(req)
      const norm = validate(body)
      const chans = await channels()
      const chan = chans.find((c) => c.id === body.channelId)
      if (!chan) throw new Error('that channel is not one the Scheduler bot belongs to — invite it there first')

      const existing = body.id ? find(body.id) : null
      if (body.id && !existing) throw new Error('no such schedule')
      const s = existing ?? {
        id: randomUUID(),
        createdBy: who(viewer(req)),
        createdAt: new Date().toISOString(),
        lastRunAt: null,
        lastResult: null,
        enabled: true,
      }
      Object.assign(s, norm, {
        channelId: chan.id,
        channelName: chan.name,
        message: String(body.message),
        // Editing re-arms from now rather than keeping a nextRunAt computed for
        // the cadence it no longer has.
        nextRunAt: null,
      })
      if (s.enabled) s.nextRunAt = new Date(nextRunAt(s, Date.now())).toISOString()
      if (!existing) schedules.push(s)
      await save()
      return json(res, 200, { schedule: view(s) })
    }

    if (path === '/api/toggle' && req.method === 'POST') {
      const { id, enabled } = await readBody(req)
      const s = find(id)
      if (!s) throw new Error('no such schedule')
      s.enabled = !!enabled
      // Re-enabling arms from *now*: no catch-up post for the pause (AC 4).
      s.nextRunAt = s.enabled ? new Date(nextRunAt(s, Date.now())).toISOString() : null
      await save()
      return json(res, 200, { schedule: view(s) })
    }

    if (path === '/api/delete' && req.method === 'POST') {
      const { id } = await readBody(req)
      const i = schedules.findIndex((s) => s.id === id)
      if (i < 0) throw new Error('no such schedule')
      schedules.splice(i, 1)
      await save()
      return json(res, 200, { ok: true })
    }

    if (path === '/api/post-now' && req.method === 'POST') {
      const { id } = await readBody(req)
      const s = find(id)
      if (!s) throw new Error('no such schedule')
      // Deliberately does not touch nextRunAt — this is the "did I wire this
      // right" button, not an extra occurrence.
      const result = await fire(s, { manual: true, by: viewer(req) })
      await save()
      return json(res, 200, { schedule: view(s), result })
    }

    if (path === '/' || path === '/index.html') {
      return send(res, 200, await readFile(join(here, 'index.html')), 'text/html; charset=utf-8')
    }
    send(res, 404, 'not found', 'text/plain')
  } catch (err) {
    json(res, 400, { error: String(err.message ?? err) })
  }
}).listen(PORT, async () => {
  await load()
  // Re-arm on boot before the first tick, so a schedule whose boundary passed
  // while the app was down is armed forward rather than fired for each missed
  // occurrence. Anything still inside the grace window fires once, on tick one.
  await tick()
  console.log(`flow scheduler → http://localhost:${PORT}  (${schedules.length} schedule${schedules.length === 1 ? '' : 's'}, tick ${TICK_MS / 1000}s)`)
  try {
    const b = await bot()
    console.log(`posting as ${b.name} in ${b.workspaceName}`)
  } catch (err) {
    console.error(`Flow identity unavailable: ${err.message ?? err}`)
  }
  setInterval(() => { tick().catch((err) => console.error('tick failed:', err)) }, TICK_MS)
})
