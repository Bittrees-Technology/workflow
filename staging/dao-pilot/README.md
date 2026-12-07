# DAO unattended pilot readout

From the Workflows checkout, display the synthetic snapshot at a fixed time:

```sh
node staging/dao-pilot/show.mjs staging/dao-pilot/example.json 2026-12-07T08:04:00Z
```

Omit the final argument to evaluate freshness against the current clock. At
`08:05:10Z`, this fixture's heartbeat becomes stale even though its last tick
reported no new work. A separately recorded stop is displayed as a reported
stop. An absent heartbeat is unknown.

The command reads a single local fixture. Snapshot fields represent projections
from the scheduler, runner, and receipt owners. The readout has no polling,
journal, API or action controls. A readout can show a paused scheduler and a
held operation at the same time. The pause entry identifies the original event,
actor, time and reason. A due retry indicates only that its recorded time has
passed.

Use the original operation IDs from each source. A CRM result and Workflows
completion are correlated only when the completion refers to the same CRM result
operation ID and result digest. The Workflows completion operation ID remains
distinct. A mismatched pair is shown as unverified. Fixture correlation tests
the view's behavior without establishing live execution or receipt authenticity.
