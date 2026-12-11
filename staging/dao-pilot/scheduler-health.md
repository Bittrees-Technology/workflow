# DAO pilot scheduler health

The observer is a local, default-off function. Call
`observeDaoSchedulerHealth({ enabled: true, now, read, cursor })` once per
fixture observation. With no explicit enablement it returns `disabled`.
`makeDaoSchedulerRead` builds the isolated input envelope. All times are UTC
epoch milliseconds. The source read time is recorded by the independent
observer. A provider failure is represented by `read: { status: 'failed' }`.

| Timing | Fixture contract |
| --- | --- |
| Expected natural cadence | 300 seconds, matching MCP scheduler status |
| Scheduled heartbeat stale | Age strictly greater than 900 seconds, matching MCP |
| Observer cadence | Simulated 60-second checks, no timer installed |
| Maximum read-to-evaluation delay | 10 seconds. An older response is invalid evidence |
| Alert delay after crossing the stale threshold | Up to 60 seconds to the next good poll plus up to 10 seconds read-to-evaluation, assuming the configured cadence and available source |

MCP only advances `lastScheduledSuccessAt` on successful cron ticks.
Its general `lastSuccessAt` also advances on manual checks. This fixture uses
the scheduled timestamp alone for health and shows manual success separately.
An empty queue with a current schedule is quiet. A deliberate pause has an
opaque event ID and time and suppresses stale alerts while paused. A failure
to read, an invalid reply, and no observed schedule are distinct outcomes.
They provide neither fresh nor stale evidence.

The consumer retains the returned JSON cursor across reads and restart. The
cursor contains the evidence watermark and one open outage marker. The first
stale read emits an alert with a stable incident ID. Later reads emit no alert
for that outage. Only a strictly newer scheduled success can clear the outage.
A scheduled success followed by another stale period has a new incident ID.
If the consumer later delivers alerts, it should commit its cursor and alert
record together and deduplicate by incident ID. The fixture emits a decision
only. It sends nothing and never starts or retries a task.

The test clock observed a quiet read at 900 seconds, then the first alert at
960 seconds with a simulated four-second evaluation delay. A fresh subprocess
reloaded the serialized cursor and emitted no second alert. In a separate
in-memory Workflows store, replay after the natural tick returned the original
run and left one synthetic run and one job.

## Dot handoff

Use the isolated fixture and tests as the evidence for now. A future carrier
could extend the existing MCP `automation_history` response if its owner
approves and tests a scoped change. Today that tool requires
`automation:read` and filters the caller's own automations, runs, and audit
records by the selected projects. The current tool does not return this pilot
health projection.

1. Attach a versioned health projection to the one automation the caller is
   already authorized to read. Bind its opaque schedule reference to the same
   tenant, subject, and selected project checks used by history. Deny missing
   scope and foreign schedule references before reading evidence.
2. Read the scheduler's latest durable **scheduled** success and its explicit
   pause audit event from a source that is independently available while the
   Mac is stopped. Use the existing successful manual sample only for the
   optional manual timestamp. Project schedule reference, scheduled and manual
   timestamps, queue category, and pause event reference and time. Keep task
   contents, CRM and Workflows identifiers, result receipts, and credentials
   out of off-Mac health evidence.
3. Use a current, independently read response to populate the evidence fields
   and stamp the observer's own read time. Treat missing, cached, denied, and
   malformed evidence as unavailable rather than inferring worker downtime.
   Maintain the cursor at the observer. An intake or manual check never
   substitutes for a natural tick.

There is no verified off-Mac path for this pilot. The fixture has no live source
connector, endpoint, polling process, or permissions change. Any future carrier needs
independently readable source evidence and the existing scoped read and
spending checks before use.

## Composed MCP fixture

`mcp-status-observer.mjs` consumes the owner-provided local MCP adapter return
value. Its Pi heartbeat is a separate signal with a 60-second expected cadence
and a strict 150-second freshness cutoff. The scheduled-success signal retains
the 300-second expected cadence and strict 900-second cutoff.

The adapter exposes occurrences and manual enqueues, and it reports pause
state. The observer needs corroboration for successful natural ticks, an empty
queue, and the pause audit event. The composed test supplies separate synthetic
records bound to the returned opaque handle and source revision. That revision
binds the fixture records to one snapshot and does not attest their authenticity.
An adapter-only response can report Pi freshness, while scheduled success stays
unobserved or cannot be reconciled with an existing cursor. Transport
unavailability preserves the cursor and provides no heartbeat or recovery.

The fixture observed a scheduled alert at 960 seconds, with a simulated
four-second read-to-evaluation delay. For Dot's **hourly** polling, the maximum
polling delay is **60 minutes after either threshold is crossed**, plus source
read and evaluation time. That is **75 minutes from the last successful
natural tick**, or **62 minutes 30 seconds from the last Pi heartbeat**,
assuming continued good reads. An unavailable source has no bounded stale
detection delay. This timing is a calculation for a future observer.

Run the boundary test from the Workflows checkout in the shared project. It
imports the separate local MCP adapter artifact directly and has no deployment
or installed service dependency:

```sh
node --test staging/dao-pilot/mcp-status-boundary.test.mjs
```

```sh
node --test tests/dao-pilot-scheduler-health.test.mjs tests/dao-pilot-crm-trigger.test.mjs
```
