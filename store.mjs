// The pieces of the server worth testing on their own: reading a request body,
// serialising writes to disk, and deciding which channels can be scheduled to.
// The first two each had a failure mode where the *first* bad input broke
// everything afterwards, which is exactly the shape of bug a unit test catches
// and a manual click-through does not. The third is a permission rule, and
// those are worth pinning down in a test whatever their shape.
//
// Nothing here talks to Flow or knows what a schedule is.

/** Bodies above this are refused; a schedule is a few hundred bytes. */
export const MAX_BODY_BYTES = 1e6

/**
 * The parsed JSON body of a request, or a rejection.
 *
 * Both rejections used to be worse than they look:
 *
 * - `JSON.parse` runs inside the `end` listener, so a throw there does **not**
 *   become a rejection of this promise — it propagates out of the emit, past
 *   the route's try/catch, and node exits on the uncaughtException. One curl
 *   typo from any channel member took down every schedule until someone
 *   noticed. Hence the try/catch: a malformed body is a 400.
 * - rejecting on an over-long body left the request stream flowing, so the
 *   sender kept filling `raw` after we had already given up on it. Pausing is
 *   what actually stops the buffering — it stops the `data` events and pushes
 *   TCP backpressure back at the sender. The rejection carries `tooLarge` so
 *   the route can answer 413 and *then* destroy the socket: destroying here
 *   would take the connection down before the response could be written, and
 *   the caller would see no status at all.
 */
export function readBody(req, { limit = MAX_BODY_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    let raw = ''
    let done = false
    const fail = (err) => {
      if (done) return
      done = true
      reject(err)
    }
    req.on('data', (c) => {
      if (done) return
      raw += c
      if (raw.length > limit) {
        raw = '' // release it; nobody is going to parse this
        req.pause()
        fail(Object.assign(new Error('body too large'), { tooLarge: true }))
      }
    })
    req.on('end', () => {
      if (done) return
      let parsed
      try {
        parsed = raw ? JSON.parse(raw) : {}
      } catch {
        return fail(new Error('malformed JSON body'))
      }
      done = true
      resolve(parsed)
    })
    req.on('error', fail)
  })
}

/**
 * Wrap an async write so calls run one at a time — two concurrent saves must
 * not interleave a tmp file and a rename.
 *
 * The subtlety is what a *failed* write does to the queue. Chaining the next
 * call onto the previous promise directly (`writing = writing.then(...)`) means
 * one rejection leaves `writing` permanently rejected: every later `.then`
 * skips its callback and hands back the original error, so nothing reaches disk
 * again for the life of the process while the UI carries on looking fine. So
 * the queue continues from a *settled* promise, and only the caller whose own
 * write failed sees that failure.
 */
export function serialWriter(write) {
  let queue = Promise.resolve()
  return function save(...args) {
    const done = queue.then(() => write(...args))
    queue = done.catch(() => {})
    return done
  }
}

/**
 * Which channels a schedule may target, from the workspace channel list.
 *
 * **Every public channel**, plus the private ones the bot has been invited to.
 * This was members-only at first, on the theory that offering anything else
 * would build a schedule that 403s at fire time — but the server's
 * `sendMessage` only refuses a *private* channel to a non-member, and
 * auto-joins on the first post to a public one. So the restriction bought
 * nothing and cost an invite per channel (operator ruling, 2026-08-28).
 *
 * `isMember` rides along so the UI can say which channels the bot will join,
 * and so the poster knows when to join explicitly rather than letting the
 * server add it silently.
 */
export function postableChannels(all) {
  return (all ?? [])
    .filter((c) => c.kind === 'standard' && !c.archivedAt && c.name && (!c.isPrivate || c.isMember))
    .map((c) => ({ id: c.id, name: c.name, isPrivate: !!c.isPrivate, isMember: !!c.isMember }))
    .sort((a, b) => a.name.localeCompare(b.name))
}
