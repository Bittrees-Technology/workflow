# Hub start recovery

`beginWorkflow` and `runAgain` share browser intent bookkeeping for the existing
`POST /api/runs/start` route. An unresolved intent retains its original operation
ID, workflow and selected connection. Changing the connection holds instead of
silently rerouting. Concurrent callers share the same POST. The server still
checks current permissions and enforces operation replay; browser state grants
no authority.

A parsed successful POST is acknowledged independently of workspace refresh.
If refresh fails, the confirmation remains and retrying the acknowledged intent
only reads. A successful current authorized workspace read resolves the captured
acknowledged intents; a read started before acknowledgement cannot resolve one.
A subsequent explicit start can then use a new operation ID.

Account changes, sign-in, sign-out, session expiry and changed server identity
invalidate the intent generation. Old start responses cannot change the new
session's notice, authority error or busy state. Unconfirmed Roles still uses the
existing locked-workspace UI and server checks.

The map is page-memory state, not a durable journal or browser-restart recovery
mechanism. Closing/reloading the page loses unresolved client intent state.
This patch does not change OwnedWorkflows, server routes, successor dispatch,
grants, device execution flags or production configuration.

Run the unit and isolated compiled-browser checks with existing dependencies:

```sh
node --test tests/hub-start-intents.test.mjs
npm run build
node scripts/hub-start-recovery.browser.mjs dist
```

The browser fixture intercepts API calls, blocks non-loopback requests and uses
fictional identities. Its effect counters prove UI request/recovery behavior,
not real Workflow jobs, CRM writes, model calls or production acceptance.
