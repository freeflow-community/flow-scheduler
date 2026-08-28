// node --test
//
// The next-run computation is the only part of this app with real logic in it,
// and the part nobody can eyeball — a daily schedule that's an hour out for
// half the year looks fine on the row and wrong once a week. So: every cadence,
// both DST edges, in named zones.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { nextRunAt, describe, validate, zonedParts, zoneOffset, zonedToUtc, INTERVALS } from '../schedule.mjs'

const utc = (s) => Date.parse(s)
const iso = (ms) => new Date(ms).toISOString()

// Read an instant back as a wall clock in a zone, for asserting "09:00 local".
const local = (tz, ms) => {
  const c = zonedParts(tz, ms)
  return `${c.year}-${String(c.month).padStart(2, '0')}-${String(c.day).padStart(2, '0')} ` +
    `${String(c.hour).padStart(2, '0')}:${String(c.minute).padStart(2, '0')}`
}

// ---------------------------------------------------------------- intervals

test('interval schedules land on the clock grid', () => {
  const from = utc('2026-08-28T12:07:33.412Z')
  const expect = {
    10: '2026-08-28T12:10:00.000Z',
    15: '2026-08-28T12:15:00.000Z',
    30: '2026-08-28T12:30:00.000Z',
    60: '2026-08-28T13:00:00.000Z',
  }
  for (const n of INTERVALS) {
    const t = nextRunAt({ kind: 'interval', intervalMinutes: n, timeZone: 'UTC' }, from)
    assert.equal(iso(t), expect[n], `every ${n} min`)
  }
})

test('a boundary instant arms the *next* boundary, never itself', () => {
  const from = utc('2026-08-28T12:15:00.000Z')
  const t = nextRunAt({ kind: 'interval', intervalMinutes: 15, timeZone: 'UTC' }, from)
  assert.equal(iso(t), '2026-08-28T12:30:00.000Z')
})

test('every interval divides the hour, from any offset', () => {
  // Walk a whole day a minute at a time: every answer must be in the future,
  // no more than one step out, and on a wall-clock multiple of the interval.
  for (const n of INTERVALS) {
    for (let m = 0; m < 1440; m += 7) {
      const from = utc('2026-08-28T00:00:00.000Z') + m * 60_000 + 13_000
      const t = nextRunAt({ kind: 'interval', intervalMinutes: n, timeZone: 'America/Los_Angeles' }, from)
      assert.ok(t > from && t - from <= n * 60_000, `every ${n} at +${m}m: ${iso(t)}`)
      const c = zonedParts('America/Los_Angeles', t)
      assert.equal(c.second, 0)
      assert.equal((c.hour * 60 + c.minute) % n, 0, `every ${n} at +${m}m landed on ${local('America/Los_Angeles', t)}`)
    }
  }
})

test('intervals align to the local clock in a half-hour-offset zone', () => {
  // Asia/Kolkata is UTC+5:30, so hourly on the *local* hour is :30 in UTC.
  // Aligning naively to the epoch would fire at :00 local +30, i.e. half past.
  const t = nextRunAt(
    { kind: 'interval', intervalMinutes: 60, timeZone: 'Asia/Kolkata' },
    utc('2026-08-28T12:07:00Z'),
  )
  assert.equal(iso(t), '2026-08-28T12:30:00.000Z')
  assert.equal(local('Asia/Kolkata', t), '2026-08-28 18:00')
})

test('a whole-hour DST shift leaves the interval grid intact', () => {
  // 01:45 EDT on fall-back day. The next quarter is 01:00 EST — same grid, one
  // real quarter-hour later. Nothing is repeated and nothing is dropped.
  const from = utc('2026-11-01T05:47:00Z')
  const t = nextRunAt({ kind: 'interval', intervalMinutes: 15, timeZone: 'America/New_York' }, from)
  assert.equal(iso(t), '2026-11-01T06:00:00.000Z')
  assert.equal(local('America/New_York', t), '2026-11-01 01:00') // the repeated hour, second pass
})

// -------------------------------------------------------------------- daily

test('daily fires at the stored wall clock, in the stored zone', () => {
  const s = { kind: 'daily', time: '09:00', timeZone: 'America/Los_Angeles' }
  // Summer: PDT is UTC-7.
  assert.equal(iso(nextRunAt(s, utc('2026-08-28T00:00:00Z'))), '2026-08-28T16:00:00.000Z')
  // Winter: PST is UTC-8 — the same 09:00 is an hour later in UTC.
  assert.equal(iso(nextRunAt(s, utc('2026-12-10T00:00:00Z'))), '2026-12-10T17:00:00.000Z')
})

test('daily rolls to tomorrow once today has passed', () => {
  const s = { kind: 'daily', time: '09:00', timeZone: 'America/Los_Angeles' }
  const t = nextRunAt(s, utc('2026-08-28T16:00:00Z')) // exactly on today's run
  assert.equal(iso(t), '2026-08-29T16:00:00.000Z')
})

test('daily holds its wall clock across spring forward (a 23-hour day)', () => {
  // US DST begins 2026-03-08. 09:00 local is 17:00Z on the 7th and 16:00Z on
  // the 8th — the run is 23 hours after the previous one, not 24.
  const s = { kind: 'daily', time: '09:00', timeZone: 'America/New_York' }
  const before = nextRunAt(s, utc('2026-03-07T12:00:00Z'))
  assert.equal(iso(before), '2026-03-07T14:00:00.000Z')
  assert.equal(local('America/New_York', before), '2026-03-07 09:00')
  const after = nextRunAt(s, before)
  assert.equal(iso(after), '2026-03-08T13:00:00.000Z')
  assert.equal(local('America/New_York', after), '2026-03-08 09:00')
  assert.equal(after - before, 23 * 3600_000)
})

test('daily holds its wall clock across fall back (a 25-hour day)', () => {
  const s = { kind: 'daily', time: '09:00', timeZone: 'America/New_York' }
  const before = nextRunAt(s, utc('2026-10-31T12:00:00Z'))
  assert.equal(local('America/New_York', before), '2026-10-31 09:00')
  const after = nextRunAt(s, before)
  assert.equal(local('America/New_York', after), '2026-11-01 09:00')
  assert.equal(after - before, 25 * 3600_000)
})

test('daily at a wall clock the spring gap deletes fires just after the gap', () => {
  // 02:30 does not exist on 2026-03-08 in New York: the clock jumps 02:00→03:00.
  // The run must land at 03:30 EDT that morning, not skip to the 9th and not
  // silently fall back an hour to 01:30 (what a naive conversion does).
  const s = { kind: 'daily', time: '02:30', timeZone: 'America/New_York' }
  const t = nextRunAt(s, utc('2026-03-08T02:00:00Z')) // 21:00 EST on the 7th
  assert.equal(iso(t), '2026-03-08T07:30:00.000Z')
  assert.equal(local('America/New_York', t), '2026-03-08 03:30')
})

test('daily at a wall clock the autumn overlap repeats fires on the first pass', () => {
  // 01:30 happens twice on 2026-11-01 in New York. One post, at the first.
  const s = { kind: 'daily', time: '01:30', timeZone: 'America/New_York' }
  const t = nextRunAt(s, utc('2026-11-01T00:00:00Z'))
  assert.equal(iso(t), '2026-11-01T05:30:00.000Z') // 01:30 EDT
  // …and the following run is a normal 24h later, not the 01:30 EST repeat.
  assert.equal(iso(nextRunAt(s, t)), '2026-11-02T06:30:00.000Z')
})

test('southern-hemisphere DST runs the other way', () => {
  // Sydney's clocks go *forward* in October and back in April.
  const s = { kind: 'daily', time: '08:00', timeZone: 'Australia/Sydney' }
  const before = nextRunAt(s, utc('2026-10-02T12:00:00Z'))
  assert.equal(local('Australia/Sydney', before), '2026-10-03 08:00')
  assert.equal(iso(before), '2026-10-02T22:00:00.000Z') // AEST, UTC+10
  const after = nextRunAt(s, before)
  assert.equal(local('Australia/Sydney', after), '2026-10-04 08:00')
  assert.equal(iso(after), '2026-10-03T21:00:00.000Z') // AEDT, UTC+11
  assert.equal(after - before, 23 * 3600_000) // clocks went forward overnight
})

// ------------------------------------------------------------------- weekly

test('weekly picks the next matching weekday in the stored zone', () => {
  const s = { kind: 'weekly', weekday: 1, time: '09:00', timeZone: 'Europe/London' } // Mondays
  const t = nextRunAt(s, utc('2026-08-28T12:00:00Z')) // a Friday
  assert.equal(iso(t), '2026-08-31T08:00:00.000Z') // BST is UTC+1
  assert.equal(local('Europe/London', t), '2026-08-31 09:00')
})

test('weekly on today, after the time, is a week out — not later today', () => {
  const s = { kind: 'weekly', weekday: 5, time: '09:00', timeZone: 'Europe/London' } // Fridays
  const from = utc('2026-08-28T09:00:00Z') // Friday 10:00 BST, past the run
  const t = nextRunAt(s, from)
  assert.equal(iso(t), '2026-09-04T08:00:00.000Z')
  assert.equal(t - from, 7 * 86400_000 - 3600_000)
})

test('weekly on today, before the time, is today', () => {
  const s = { kind: 'weekly', weekday: 5, time: '09:00', timeZone: 'Europe/London' }
  assert.equal(iso(nextRunAt(s, utc('2026-08-28T06:00:00Z'))), '2026-08-28T08:00:00.000Z')
})

test('weekly holds its wall clock across a DST change', () => {
  // Europe/London leaves BST on 2026-10-25. Sunday 09:00 is 08:00Z the week
  // before and 09:00Z the week after; the interval between runs is 169 hours.
  const s = { kind: 'weekly', weekday: 0, time: '09:00', timeZone: 'Europe/London' }
  const before = nextRunAt(s, utc('2026-10-18T00:00:00Z'))
  assert.equal(iso(before), '2026-10-18T08:00:00.000Z')
  const after = nextRunAt(s, before)
  assert.equal(iso(after), '2026-10-25T09:00:00.000Z')
  assert.equal(local('Europe/London', after), '2026-10-25 09:00')
  assert.equal(after - before, 169 * 3600_000)
})

test('a schedule is never armed in the past, whatever the cadence', () => {
  const now = utc('2026-03-08T06:59:00Z') // mid-transition in the US
  const cases = [
    { kind: 'interval', intervalMinutes: 10, timeZone: 'America/New_York' },
    { kind: 'interval', intervalMinutes: 60, timeZone: 'Asia/Kathmandu' }, // UTC+5:45
    { kind: 'daily', time: '00:00', timeZone: 'America/New_York' },
    { kind: 'daily', time: '23:59', timeZone: 'Pacific/Auckland' },
    { kind: 'weekly', weekday: 0, time: '02:30', timeZone: 'America/New_York' },
    { kind: 'weekly', weekday: 6, time: '12:00', timeZone: 'UTC' },
  ]
  for (const s of cases) assert.ok(nextRunAt(s, now) > now, JSON.stringify(s))
})

// ------------------------------------------------------------- zone helpers

test('zonedToUtc round-trips an ordinary wall clock', () => {
  const t = zonedToUtc('America/Los_Angeles', 2026, 8, 28, 9, 0)
  assert.equal(iso(t), '2026-08-28T16:00:00.000Z')
  assert.equal(zoneOffset('America/Los_Angeles', t), -7 * 3600_000)
})

// -------------------------------------------------------- words and guards

test('cadences read as English', () => {
  assert.equal(describe({ kind: 'interval', intervalMinutes: 15 }), 'every 15 min')
  const at = utc('2026-08-28T12:00:00Z')
  assert.equal(describe({ kind: 'daily', time: '09:00', timeZone: 'America/Los_Angeles' }, at), 'daily at 09:00 PDT')
  assert.equal(describe({ kind: 'weekly', weekday: 1, time: '09:00', timeZone: 'America/Los_Angeles' }, at),
    'Mondays at 09:00 PDT')
  // Same schedule, winter: the label follows the zone, it isn't stored.
  assert.equal(describe({ kind: 'daily', time: '09:00', timeZone: 'America/Los_Angeles' }, utc('2026-12-10T12:00:00Z')),
    'daily at 09:00 PST')
})

test('validate normalises good input and rejects the rest', () => {
  const ok = validate({ kind: 'daily', time: '9:05', timeZone: 'UTC', channelId: 'c1', message: 'hi' })
  assert.equal(ok.time, '09:05')
  assert.equal(ok.weekday, null)

  const bad = [
    { kind: 'interval', intervalMinutes: 7, channelId: 'c1', message: 'hi' }, // not an offered interval
    { kind: 'daily', time: '25:00', channelId: 'c1', message: 'hi' },
    { kind: 'weekly', time: '09:00', weekday: 9, channelId: 'c1', message: 'hi' },
    { kind: 'daily', time: '09:00', channelId: 'c1', message: '   ' }, // empty message
    { kind: 'daily', time: '09:00', message: 'hi' }, // no channel
    { kind: 'daily', time: '09:00', timeZone: 'Mars/Olympus', channelId: 'c1', message: 'hi' },
    { kind: 'cron', channelId: 'c1', message: 'hi' },
  ]
  for (const b of bad) assert.throws(() => validate(b), JSON.stringify(b))
})
