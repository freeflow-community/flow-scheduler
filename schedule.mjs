// Next-run computation for the six cadences. Pure functions, no I/O, no
// dependencies — which is what makes the DST cases testable (`node --test`).
//
// Everything here works in *epoch milliseconds*. A schedule's `timeZone` is an
// IANA name ("America/Los_Angeles"); the zone maths goes through Intl, which
// ships with node and already knows the tzdata.

const MIN = 60_000

export const INTERVALS = [10, 15, 30, 60] // fixed choices — no cron, no free-form
export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

// --- zone primitives -------------------------------------------------------

const fmtCache = new Map()
function partsFormatter(timeZone) {
  let f = fmtCache.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23', // h23, not hour12:false — the latter can hand back hour "24"
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
    fmtCache.set(timeZone, f)
  }
  return f
}

/** The wall clock in `timeZone` at instant `ms`, as plain civil numbers. */
export function zonedParts(timeZone, ms) {
  const p = {}
  for (const { type, value } of partsFormatter(timeZone).formatToParts(ms)) {
    if (type !== 'literal') p[type] = Number(value)
  }
  return { year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute, second: p.second }
}

/** Zone offset at instant `ms`, in ms east of UTC (so -7h for PDT). */
export function zoneOffset(timeZone, ms) {
  const c = zonedParts(timeZone, ms)
  return Date.UTC(c.year, c.month - 1, c.day, c.hour, c.minute, c.second) - Math.floor(ms / 1000) * 1000
}

/**
 * Civil wall clock in `timeZone` → epoch ms.
 *
 * Two candidate instants, because the offset we need is the offset *at the
 * answer*, which we don't have yet. Both DST edges are handled explicitly:
 * an ambiguous time (the repeated hour in autumn) resolves to the **first**
 * occurrence, and a nonexistent one (the skipped hour in spring) resolves to
 * the first real instant after the gap rather than silently landing an hour
 * earlier — which is what a naive two-step conversion does.
 */
export function zonedToUtc(timeZone, year, month, day, hour, minute) {
  const civil = Date.UTC(year, month - 1, day, hour, minute)
  const o1 = zoneOffset(timeZone, civil)
  const t1 = civil - o1
  const o2 = zoneOffset(timeZone, t1)
  if (o1 === o2) return t1 // no transition in play — the common case
  const t2 = civil - o2
  if (zoneOffset(timeZone, t2) === o2) return t2
  if (zoneOffset(timeZone, t1) === o1) return t1
  return Math.max(t1, t2) // gap: this wall clock never happens, fire just after it
}

/** Civil-date arithmetic (no zone involved): shift a wall clock by whole days. */
function addDays(c, days) {
  const d = new Date(Date.UTC(c.year, c.month - 1, c.day + days, c.hour, c.minute))
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: c.hour, minute: c.minute }
}

const civilWeekday = (c) => new Date(Date.UTC(c.year, c.month - 1, c.day)).getUTCDay()

// --- next run --------------------------------------------------------------

/**
 * The next fire time strictly after `from`, or null if the schedule can't
 * produce one (paused schedules are the caller's business, not this function's).
 *
 * Intervals are aligned to the wall clock *grid* rather than to the moment of
 * creation, so every-15 lands on :00/:15/:30/:45 and a restart never drifts.
 * The grid is computed from the zone's offset, which keeps it on the local
 * quarter-hour in half-hour-offset zones like Asia/Kolkata too. Whole-hour DST
 * shifts leave the grid invariant (60 is a multiple of every interval we
 * offer), so autumn repeats no run and spring drops none.
 */
export function nextRunAt(schedule, from = Date.now()) {
  const tz = schedule.timeZone || 'UTC'
  if (schedule.kind === 'interval') {
    const step = Number(schedule.intervalMinutes) * MIN
    if (!INTERVALS.includes(Number(schedule.intervalMinutes))) throw new Error(`bad interval: ${schedule.intervalMinutes}`)
    const off = zoneOffset(tz, from)
    return Math.floor((from + off) / step) * step + step - off
  }

  const [hour, minute] = parseTime(schedule.time)

  if (schedule.kind === 'daily') {
    let c = zonedParts(tz, from)
    for (let i = 0; i < 4; i++) {
      const t = zonedToUtc(tz, c.year, c.month, c.day, hour, minute)
      if (t > from) return t
      c = addDays(c, 1)
    }
    throw new Error('daily schedule produced no next run')
  }

  if (schedule.kind === 'weekly') {
    const want = Number(schedule.weekday)
    if (!(want >= 0 && want <= 6)) throw new Error(`bad weekday: ${schedule.weekday}`)
    const today = zonedParts(tz, from)
    // 0..8, not 0..7: when today *is* the day but its time has passed, the
    // answer is a week out, and a spring-forward gap can push it one further.
    for (let i = 0; i <= 8; i++) {
      const c = addDays(today, i)
      if (civilWeekday(c) !== want) continue
      const t = zonedToUtc(tz, c.year, c.month, c.day, hour, minute)
      if (t > from) return t
    }
    throw new Error('weekly schedule produced no next run')
  }

  throw new Error(`unknown schedule kind: ${schedule.kind}`)
}

export function parseTime(time) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(time ?? ''))
  if (!m) throw new Error(`bad time (want HH:MM): ${time}`)
  const hour = Number(m[1])
  const minute = Number(m[2])
  if (hour > 23 || minute > 59) throw new Error(`bad time (want HH:MM): ${time}`)
  return [hour, minute]
}

// --- words -----------------------------------------------------------------

/** The zone's own short name at that instant — "PDT" in summer, "PST" in winter. */
export function zoneLabel(timeZone, ms = Date.now()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' }).formatToParts(ms)
    return parts.find((p) => p.type === 'timeZoneName')?.value ?? timeZone
  } catch {
    return timeZone
  }
}

/** The cadence as a human reads it: "every 15 min", "daily at 09:00 PDT". */
export function describe(schedule, at = Date.now()) {
  if (schedule.kind === 'interval') return `every ${schedule.intervalMinutes} min`
  const zone = zoneLabel(schedule.timeZone || 'UTC', at)
  if (schedule.kind === 'daily') return `daily at ${schedule.time} ${zone}`
  if (schedule.kind === 'weekly') return `${WEEKDAYS[Number(schedule.weekday)]}s at ${schedule.time} ${zone}`
  return schedule.kind
}

/** Reject a half-built schedule before it reaches disk. Returns normalised fields. */
export function validate(input) {
  const kind = input.kind
  const timeZone = input.timeZone || 'UTC'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
  } catch {
    throw new Error(`unknown time zone: ${timeZone}`)
  }
  if (!input.channelId) throw new Error('pick a channel')
  if (!String(input.message ?? '').trim()) throw new Error('the message is empty')

  if (kind === 'interval') {
    const n = Number(input.intervalMinutes)
    if (!INTERVALS.includes(n)) throw new Error(`interval must be one of ${INTERVALS.join('/')} minutes`)
    return { kind, timeZone, intervalMinutes: n, time: null, weekday: null }
  }
  if (kind === 'daily') {
    const [h, m] = parseTime(input.time)
    return { kind, timeZone, intervalMinutes: null, time: `${pad(h)}:${pad(m)}`, weekday: null }
  }
  if (kind === 'weekly') {
    const [h, m] = parseTime(input.time)
    const weekday = Number(input.weekday)
    if (!(weekday >= 0 && weekday <= 6)) throw new Error('pick a weekday')
    return { kind, timeZone, intervalMinutes: null, time: `${pad(h)}:${pad(m)}`, weekday }
  }
  throw new Error(`unknown schedule kind: ${kind}`)
}

const pad = (n) => String(n).padStart(2, '0')
