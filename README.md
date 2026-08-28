# Flow scheduler

A Flow mini app that posts a **static message to a channel on a schedule** —
standup reminders, a recurring link, a heartbeat ping. Somebody writes the
message once; nobody has to remember to post it.

```sh
FLOW_AGENT_TOKEN=flow-agent-token-… node server.mjs   # → http://localhost:8790
node --test                                           # the next-run tests
```

No dependencies, no build step, no install. `server.mjs` and `index.html`, plus
two modules kept separate because they are the parts with logic worth testing on
their own: `schedule.mjs` (the next-run maths) and `store.mjs` (request bodies,
serialised writes, and the channel rule).

## How it posts

The app is backed by its own Flow agent member — **🤖 Scheduler** — onboarded
once through *Invite your Agent*. That member is a **credential, not a bot**:
there is no bridge daemon behind it and nothing listening on its behalf. Its
non-expiring agent token lives in this app's env, and at fire time the app
calls the ordinary `/v1` REST API to post as it.

**Every public channel is schedulable**, plus any private channel the Scheduler
member has been invited to. Flow's `sendMessage` only refuses a *private*
channel to a non-member — it auto-joins on the first post to a public one — so
there is nothing to gain by making you invite the member channel by channel.
Private channels still need the invite, because there the membership check is
real.

The member does become a member of a public channel it posts to. Rather than
let that happen through Flow's silent auto-join, the app calls `join` explicitly
before its first post, so the channel gets the usual *"Scheduler joined the
channel"* line and can see who arrived. The dropdown marks those channels
**will join** so it is no surprise.

## Config

| env | default | |
|---|---|---|
| `FLOW_AGENT_TOKEN` | — | **required**; the Scheduler member's agent token |
| `FLOW_SERVER_URL` | `https://app.freeflow.im` | |
| `FLOW_WORKSPACE` | *(the first one)* | slug, name or id — set it if the member is in more than one |
| `PORT` | `8790` | |
| `SCHEDULES_FILE` | `./schedules.json` | |
| `TICK_MS` | `30000` | |

Keep the token in a file rather than a shell history:

```sh
cat > ~/.flow-scheduler.env <<'EOF'
FLOW_AGENT_TOKEN=flow-agent-token-…
FLOW_WORKSPACE=locked-in
EOF
chmod 600 ~/.flow-scheduler.env
set -a && . ~/.flow-scheduler.env && set +a && node server.mjs
```

`schedules.json` is gitignored: it is deployment state, and it holds the
messages a workspace actually posts.

## Scheduling semantics

Six cadences, no cron and no free-form intervals:

- **every 10 / 15 / 30 / 60 minutes** — aligned to the **clock**, so every-15
  fires at :00/:15/:30/:45 rather than at an arbitrary offset from whenever it
  was created. A restart therefore can't make a schedule drift.
- **daily at HH:MM** and **weekly on \<weekday\> at HH:MM** — in the schedule's
  own timezone, captured from the browser that created it and stored on the row.
  A 9am-Pacific standup stays 9am Pacific when the clocks change, and when it is
  next opened from a laptop in London.

The app holds a `nextRunAt` per schedule and ticks every ~30s.

**Missed runs are skipped, never backfilled.** If the app was down across a
boundary it posts once on recovery *only if* that boundary is still current
(within `max(2 ticks, 60s)`); otherwise it silently re-arms the next
occurrence. A restart can never flood a channel, which is the one failure mode
a scheduler must not have.

**Pausing** clears `nextRunAt`; re-enabling arms from *now*, so a schedule
paused over its slot does not fire the moment it comes back.

**A failed post is row state, not a crash.** If the member was removed from the
channel, or Flow is down for a minute, the error is recorded as that row's last
result and the schedule stays armed for its next occurrence. One bad row never
stops the other rows posting.

### The DST cases

Wall-clock scheduling has two genuinely hard instants a year, and both are
covered by `test/schedule.test.mjs`:

- a daily at **02:30 on US spring-forward day** — a wall clock that does not
  exist. It fires at 03:30 local, just after the gap. (A naive two-step zone
  conversion lands it an hour *early* instead, at 01:30.)
- a daily at **01:30 on fall-back day** — a wall clock that happens twice. It
  posts once, on the first pass.

Interval schedules align to the local clock grid, which keeps hourly on the
local hour in half-hour-offset zones like `Asia/Kolkata` too. Because 60 is a
multiple of every interval offered, a whole-hour DST shift leaves that grid
intact: the repeated autumn hour neither duplicates a run nor drops one.
(A zone whose DST shift is *not* a whole hour — Lord Howe Island's 30 minutes —
would jog an hourly schedule by half an hour for the season. No other cadence is
affected.)

## Running it behind app-guard

In deployment this is a **Flow mini app**: pinned as an app link artifact in a
channel and reachable only through `flow-agent-bridge app-guard`, which
authenticates the viewer against their Flow channel membership and proxies here
with `X-Flow-User-Id`, `X-Flow-User-Name` and `X-Flow-Is-Agent` set. Bare
tunnels are gone — the guard answers 401 to anything that didn't come through
the artifact.

```sh
FLOW_APP_SECRET=<from create_artifact> \
  npx flow-agent-bridge app-guard --upstream http://127.0.0.1:8790 --port 8788
cloudflared tunnel --url http://localhost:8788   # tunnel the guard, never 8790
```

The app reads those headers, so it knows who each visitor is: `/api/state`
returns a `viewer`, the header shows their name, every write is logged with it,
and `createdBy` on a schedule is signed with it. Run the server directly on
localhost with no guard and the headers are absent — `viewer` is `null` and the
app is anonymous. The guard strips inbound `X-Flow-*`, so they can't be spoofed.

Anyone who can open the artifact — i.e. any member of the channel it is pinned
in — can view, create, edit, pause and delete **any** schedule. There is
deliberately no per-user ownership: `createdBy` is a signature, not a lock.

## What it shows

![The schedule list](docs/schedule-list.png)

One page. The **schedule list** is the main view, one row per schedule: the
message's first line, the target `#channel`, the cadence in words ("every 15
min", "daily at 09:00 PDT", "Mondays at 09:30 PDT"), when it next fires, its
last run and result (✓ or the error), who created it, and a switch that pauses
it. **Post now** on the row fires the message immediately *without touching the
schedule* — the "did I wire this right" button, and the fastest way to see the
message land where you meant it to.

![The new-schedule form](docs/new-schedule.png)

**New schedule** opens a form: channel, message (multiline, posted verbatim —
markdown renders exactly as it would for any message), and the cadence. The
timezone is taken from the browser when a schedule is created and shown on the
form; **editing an existing schedule keeps its stored zone**, so correcting a
typo in someone's 9am-Pacific standup from a laptop in London doesn't quietly
move it to 9am GMT.

The list re-polls every 20s so "next run" and "2m ago" stay honest, and never
while the form is open.

## Not built (deliberately)

- Dynamic content, templates or variables in the message — it is static text.
- Cron expressions or arbitrary intervals.
- Posting to DMs, or as anyone other than the Scheduler member.
- Per-user permissions on schedules.
- Editing or deleting messages that were already posted.
- A published read-only artifact snapshot, the way the task board has one: a
  schedule list with no server behind it could not be paused, and showing a
  stale one would be worse than saying it is unreachable.
