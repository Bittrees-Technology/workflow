# Hub start recovery

`beginWorkflow` and `runAgain` share browser intent bookkeeping for the existing
`POST /api/runs/start` route. An unresolved intent retains its original operation
ID, workflow and selected connection. Changing the connection holds instead of
silently rerouting. Concurrent callers share the same POST. The server still
checks current permissions and enforces operation replay; browser state grants
no authority.

A start needs a server-generated run UUID distinct from the operation ID.
Any returned workflow, operation and connection references must match the request.
A malformed or conflicting reply leaves the original intent unconfirmed.
The hub never automatically retries it. Retry start submits the original body.

A valid start is acknowledged independently of workspace refresh.
If refresh fails, the confirmation remains and retrying the acknowledged intent
only reads. Check status uses the existing workspace GET. History is filtered
by workflow and limited to 100 rows. Only an exact workflow ID and returned
run ID in a current authorized response can show status. An omitted run stays
confirmed even if another workflow has readable history. Workspace refresh
never authorizes another POST.

The drawer and failed-run controls say Retry start while a reply is uncertain.
Only Start another run can replace a confirmed intent with a new operation.
The last confirmed reference per workflow stays in Work activity while that
next reply is uncertain. A new confirmation replaces the previous reference.

Account changes, sign-in, sign-out, session expiry and changed server identity
invalidate the intent generation. Old start responses cannot change the new
session's notice, authority error or busy state. Unconfirmed Roles still uses the
existing locked-workspace UI and server checks.

Before a POST, the tab saves the operation UUID and a correlation digest of
the actor, workflow, revision, adapter, operation and connection in sessionStorage.
The key is specific to the actor and workflow. No device ID, user name, CRM
payload, token or response is saved. Storage failure prevents submission.

The tab also saves a temporary `prepared` marker. Before the request
leaves the tab, the client removes that marker and reads the reference back.
Older or possibly transmitted references are restricted to status checks
after reload. Browser storage cannot establish permission or prove absence.

**Review previous start** is available for a restored prepared reference.
Local AI requires the original connection to be selected again. An explicit
review uses the status GET with the exact workflow and any selected connection.
Only a positive `reviewOnly` response for an authorized, active scope with
no recorded operation allows a confirmation prompt. The prompt warns that a
request may still be in flight. A 404, denial or inconsistent response never
permits a retry. The server checks again after confirmation. A matching run
found on either read resolves the operation without submitting it again.

If both reads allow review, the client consumes the marker, submits the
original operation and binding once, and checks the acknowledged run ID
against a fresh status read. The existing unique actor and operation pair
prevents two tabs from creating two runs. A conflict or uncertain result
requires another status check. Confirmation is a UI safeguard. Every
submission still requires the server's ordinary authorization.

After reload, Check previous start uses GET /api/runs/start-status with the
operation and digest in headers. There is no automatic POST or catalogue scan.
The server uses the authenticated actor and operation, current Roles checks
(view, execute and run history), active pinned definition and, for Local AI,
the original step-zero device with current ownership, expiry and revocation
checks. A match returns only the run ID, workflow ID, operation ID and digest.
Missing or inconsistent evidence stays unresolved. Only a confirmed start
offers Start another run. A tab closed or cleared loses this hint. Other tabs
and devices do not share an exactly-once guarantee for independently created IDs.
Owned workflows, governed work, CRM approvals and device dispatch remain separate.

Run the unit and isolated compiled-browser checks with existing dependencies:

```sh
node --test tests/hub-start-intents.test.mjs
npm run build
node scripts/hub-start-recovery.browser.mjs dist
```

The pull request validation job runs the same Chromium fixture after the build.
The fixture intercepts API calls, blocks non-loopback requests and uses fictional
identities. Its counters measure simulated effects only. A live Workflow job and
its corresponding CRM receipt require separate verification.
