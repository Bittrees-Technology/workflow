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

The map lives in page memory. Closing or reloading the page loses unresolved
client intent state.
This patch does not change OwnedWorkflows, server routes, successor dispatch,
grants, device execution flags or production configuration.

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
