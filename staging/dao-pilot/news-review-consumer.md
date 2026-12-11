# News review handoff for the DAO fixture

`prepareNewsReviewFixture(input, readApprovedDisplay)` defaults to disabled.
It accepts only the existing DAO staging namespace and fixture source. The
input has `reference: { articleId, cid }`, a millisecond clock, a separate
News eligibility confirmation, and an optional previous hold. There is no
connector, source query, schedule or cursor writer.

The fixture checks the confirmation's item, CID, and age before calling the
display reader. For this first pilot only the current public feed revision is
eligible. News must make that decision for the exact revision with its current
publication checks. The `public` confirmation includes the current feed CID and
an opaque projection ID. The display reader returns that same item, CID and
projection ID. Workflows takes only approved display fields and validates them
against the existing briefing event contract. In production the decision and
display projection would have to be bound by the source. These fixture values
have no live authority.

Verified withdrawal, draft, or replacement by another current feed revision
produces an explicit exclusion for this event without reading display fields.
Pending publication, stale or mismatched confirmation, and temporary source
failure retain the exact opaque item and CID. Only reason, time and attempt
metadata accompany them. Recheck no sooner than ten minutes, for up to three
checks total. A new qualifying confirmation can admit a pending revision
during that window. Exhausted holds, invalid intake fields, oversized payloads,
and missing review material park the record and emit one stable alert decision.
The caller retains the hold across reads so unchanged parked results stay quiet.
The fixture sends no notifications. A parked record needs review under its
original identity. There is no automatic skip, reset or cursor advance.

## HTTP 400 evidence

The checked-in Workflows route maps schema validation errors to HTTP 400. The
fixture reproduced invalid shapes with synthetic inputs: blank publication,
invalid date, too many points, a malformed author, a non-web source URL and
oversized context. The decision exposes only allowlisted field names. The
separate 24,000-byte request bound corresponds to HTTP 413 in the source.
These cases do not identify the field or content in Acer's recorded failure.
The suspect record and live cursor were outside this test.

## Acer runner recovery fixture

`scripts/services/news-proposals.mjs` now requires an explicit
`NEWS_PROPOSALS_SOURCE_MODULE` for the staged recovery. Its
`readNextApprovedProjection(cursor)` returns one candidate, a hold, or
`null` for an empty queue. A candidate carries `position`, `reference`,
`approvalCheckedAt` and `projection`. The runner performs no legacy archive
scan and stays disabled without this module.

The [source adapter](../../scripts/services/news-proposal-source.mjs) takes
a bounded enumerator that returns only `{ position: { time, cid }, reference: { articleId, cid } }`
and a resolver bound to News' existing `resolveCurrentFeedHandoff`. The
adapter checks the requested item, full CID and current public feed CID.
It calls the approval's own display accessor with the same projection ID.
It verifies the reply's identity and copies only allowlisted display fields.
The adapter checks the 15-second deadline before and after the accessor.
The runner checks it again immediately before the POST. Holds report a stable
code and retain the cursor even when source approval is unavailable.

The runner uses the receiving trigger's schema and request size bound before
opening the submission configuration. It reports just validation field paths
and codes. Its local status keeps an opaque key so the same rejection remains
quiet across restarts. A rejected or mismatched projection makes no POST and
leaves the cursor unchanged. A lost reply retries the same CID and relies on
the receiver's existing CID and follow-up-type deduplication. The cursor moves
only after acknowledgement.

The test imports the actual service entry point with disposable in-memory
files and a stubbed receiver. It tests stale or unavailable approval, a wrong
item or current CID, a mismatched projection ID and expiry during config
read. It also tests a valid dispatch and a lost reply. First review and Word
Map eligibility are outside this connector.

Before any Acer release, bind the adapter to the News-owned resolver and an
approved metadata-only enumerator. Package the runner, adapter, shared
Workflows schema and existing Zod dependency together. Verify the package
offline and keep the timer paused until a separately approved exact-CID
acceptance. The fixture uses no live resolver, pool or credentials.

```sh
node --test tests/news-proposals-runner.test.mjs tests/dao-pilot-news-review-consumer.test.mjs tests/news-trigger.test.mjs
```

## Dot handoff

`ready` means the fixture produced a valid input for the existing intake. The
in-memory test checks paused human runs, pending steps, one run per applicable
CID and review type, and zero device jobs on the original and a replay.
The live intake's `accepted` flag can also accompany zero creations. For future
live acceptance, verify the exact CID's authorized proposal and step metadata
before calling a handoff successful. The smallest remaining gate is a
source-owned current eligibility decision and approved display projection for
one exact public CID. There is no production reader or release in this patch.

```sh
node --test tests/dao-pilot-news-review-consumer.test.mjs tests/news-trigger.test.mjs
```
