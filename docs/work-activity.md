# Work activity

Work activity presents the existing authorized run history as a Kanban board or
list. The same component serves project runs and the owner's scoped workflows.
Search matches workflow, role and original run IDs. Cards expand to the existing
completion evidence, pause/resume and cancellation controls, using the current
revision and server-side authorization checks.

Lanes derive from source state rather than a separate board database:

- Backlog: paused run.
- Ready: current automated step awaiting execution or an eligible expired-lease retry.
- In progress: current step has a device job with an unexpired execution lease.
- Review: current step requires the assigned human role.
- Blocked: failed/unknown state, exhausted retries or inconsistent completion.
- Done: source reports completed and every step is completed.

Cancelled runs retain evidence in a separate expandable history. A lease denotes
assignment, not proof that a device is healthy or completed its work. Older step
receipts cannot advance the next step. Source-controlled work without hub runs
continues to appear in the workflow registry, not as invented execution cards.

Links of the form `?workflow=ID&run=RUN_ID` open Work activity and expand the
matching authorized card. IDs are navigation hints only; existing workspace and
Roles checks decide which records are returned. No new device/source grants,
workflow execution types, database schema or completion endpoints are introduced.
