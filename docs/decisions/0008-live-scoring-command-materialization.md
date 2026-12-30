# ADR 0008: Materialize Native Live Scoring Commands

GitHub tracks implementation and approval in [issue #55](https://github.com/EmilioG2004/Ruski-Report/issues/55).

## Scorekeeper workflow

Use the native app while online. An administrator invites each scorekeeper and
assigns a tournament or individual matches. The app uses a separate Keychain
service and HTTP client for scoring. Administrator cookies and community
account tokens remain scoped to their existing APIs. Provisioning, recovery,
assignment revocation, and account disable use administrator authorization.
Only a hash of a one-time invite or bearer token is stored. Login is throttled.
An active assignment grants access at its stated scope. A tournament-wide
assignment grants every eligible match in that tournament, including matches
that also have overlapping individual assignments.

| Action | Server behavior |
| --- | --- |
| Start | Open an assigned match with two resolved participants. Freeze the roster and enter Guy2Guy with an in-progress, partial scorecard. |
| Begin Normal | Record the scorer-selected first team after the opening contest. The opening contest itself contributes no cup or attempt statistics. |
| Score | Record one outcome against an explicit frozen player ID. The app preselects the server's suggested shooter, and the scorer can change the player before submitting. |
| Redemption | Mark the current round as redemption and select the team taking redemption shots. |
| Overtime | From redemption, begin the next numbered overtime and select its first team. A later redemption retains that overtime number. |
| Undo | Reverse the latest effective scoring or phase action identified by the displayed sequence. Restore its prior score, suggestion, and phase. Start and Finalize are outside scorer undo. |
| Finalize | Require at least one attempt and a unique winner under canonical scoring, then publish the official result and relinquish the lease. Further corrections use the administrator workflow. |

The scorer controls timing and adjudication. A shooter suggestion advances
through the roster and alternates teams in normal play and overtime. In
redemption, a Make retains the same suggestion and other attempts advance
within the chosen team. A Vom records a non-shot occurrence and leaves the
suggestion alone. Explicit selections and phase buttons allow unusual real
play to be recorded without simulating referee calls. The server enforces
match eligibility, participant attribution, phase transitions, and finality.
Start is available for scheduled or administrator-rescheduled eligible matches
in an enabled tournament. A match already carrying an Excel scoring revision
requires an explicit administrator handoff before it can be claimed in-app.
Byes, completed legacy matches, and matches with unresolved participants are
ineligible.

Keep three separate facts: match status, score availability, and active
scoring phase. The phase includes `overtimeRound`, zero through regulation and
its redemption, then 1, 2, ... for each successive overtime and its redemption.
Keep the last phase in finalized history. Match scores and winner use the
existing canonical total cup effects. A new overtime increments the phase
counter without resetting the aggregate score. Dynamic rows and overtime
rounds have no match-level product cap.

Reuse the canonical Ruski reduction. Make is a make and removes one cup. Miss,
Splash-Out, Guy, Di, and Tri each count as one miss, with Di and Tri applying
two and three cups respectively. Vom updates its own count. A phase transition
has no shot or cup effect. Persist the authoritative phase and turn on each
occurrence; keep shooter suggestions separate from score calculation.

## Private HTTP contract

The following paths are relative to `/api/scoring/v1`.

| Endpoint | Contract |
| --- | --- |
| `POST /auth/activate`, `POST /auth/login`, `GET /auth/session`, `DELETE /auth/session` | Activation accepts `{token, password}` and login accepts `{loginName, password}`. Issuance returns `{profile, expiresAt, accessToken}`. Restore returns `{profile, expiresAt}` and sign-out returns `204`. |
| `GET /assignments` | List only assigned, eligible or resumable matches, with stable tournament and match IDs and a safe writer status. |
| `POST /matches/:matchId/claim` | Return `{state, lease}`. The owned lease has the server-time expiry and fence. A repeated claim by the owning authenticated device session returns the same active ownership. |
| `GET /sessions/:sessionId` | Return `{state, lease}` and allowed actions, with current assignment authorization. |
| `POST /sessions/:sessionId/heartbeat`, `POST /sessions/:sessionId/release` | Accept `{fencingToken}`. Heartbeat returns the renewed lease, and release returns `{released}`. Neither changes the session version or publishes a projection. A repeated release of the same lease has no additional effect. |
| `POST /sessions/:sessionId/commands` | Accept `{commandId, expectedVersion, fencingToken, action}` and return the immutable command receipt. Match and tournament are derived from the authorized session. |
| `GET /sessions/:sessionId/receipts/:commandId` | Return a receipt for its original authorized actor, or `404 SCORING_RECEIPT_NOT_FOUND` if no receipt is available to that actor. |
| `GET /sessions/:sessionId/history?cursor=…` | Return a bounded page at a pinned session version with a cursor based on action sequence. |
| `GET /sessions/:sessionId/undo-preview` | For the active writer, return the target action and exact score, phase, turn, and shooter that Undo would restore at the returned session version. |
| `GET /availability` | Return `{enabled: true}` without authentication when the scorer module is enabled. |

The command discriminator is `start`, `begin_normal`, `shot`, `vom`,
`enter_redemption`, `begin_overtime`, `undo`, or `finalize`. Phase actions carry
the relevant `teamId`. A shot carries `playerId`, `outcome` (`make` or `miss`),
and an optional classification for misses. A Vom only needs `playerId`.
Undo carries the displayed `targetSequence`. Stable IDs for sessions and
commands are UUIDs. Session versions are nonnegative JSON safe integers.
Command sequences and projection versions are positive safe integers. Use
decimal strings for fencing tokens. The receipt includes the command ID,
accepted session version, activated projection version, and the compact state
after that command. State includes participant identities, score availability,
frozen roster membership and slot, mode and round, turn, suggested player,
undo target, and allowed actions. Lease
expiry is returned separately because heartbeat can change it without a score
command. History entries include the command sequence, logical occurrence ID,
phase, action, and whether an Undo had voided it at the selected version.

Use the existing error envelope with `UNAUTHORIZED` (401), `FORBIDDEN` (403),
or `CONFLICT` (409) as its top-level code. Set the scoring-specific reason
in `details[].code`. Use `SCORER_AUTH_REQUIRED` for absent, invalid, expired,
or revoked credentials, and `SCORER_ASSIGNMENT_REQUIRED` when the credential
is valid but lacks the resource assignment. Return conflict reasons
`SCORING_COMMAND_REUSED`, `SCORING_VERSION_STALE`, `SCORING_WRITER_CONFLICT`,
`SCORING_ACTION_UNAVAILABLE`, or `SCORING_RESULT_TIED`. Malformed input uses the
existing validation response convention. Rate-limited sign-in uses `429`.
Responses omit secrets, other writers' identities, and raw persistence details.

The iOS workspace owns one foreground heartbeat and one pending command.
It applies a receipt only if it is consistent with the current server version.
For an ambiguous result it checks the receipt first, fetches current state,
and retries the identical command only if the original fence and version are
still valid. A new action requires a new command ID. On relaunch, read server
state and recover the current lease through the same authenticated session;
the scorecard may retain an already-sent command's ID for receipt lookup,
without storing unsent actions or replaying commands from disk. A lost finalize
response can still be reconciled after its lease is released. If a receipt
predates current state, show its outcome without replacing the newer state.

## Transaction and storage

Use append-only commands, canonical occurrences, and versioned void markers
with a compact, rebuildable current session state. Version zero represents a
claimed match before Start. One accepted action increments the session version
once. Derive the logical occurrence ID from the stable session ID and command
ID using a versioned UUID namespace. Preserve the effective event sequence on
finalization, including gaps from Undo, so the existing public
`<match public key>:event:<sequence>` stays stable. Retain the logical
occurrence ID as source provenance on the final revision. Persist the prior
compact state or a previous effective action
pointer so Undo can reverse one action without copying the event history.
Replay sees the original and its Undo. A pinned scorecard applies only void
markers visible at its cutoff. Each marker excludes its single target and
later actions remain effective.

Authorize the scorekeeper and assignment inside the mutation transaction, with
locks shared by revocation and disable. Receipts are unique by `(sessionId,
commandId)` and bound to the actor. Compute a server-owned digest of normalized
action, expected version, and originally submitted fence. Check an authorized
existing receipt before requiring a current fence, expected version, or open match. Return it exactly
on a same-digest retry and reject changed payloads. New writes lock and check
the canonical match/lease and expected version. Lease transfer increments the
fence. Use an authenticated device session for the lease holder, the individual
scorekeeper for audit, and a server-controlled clock for lease expiry. Excel,
live scoring, and operator correction share the same writer coordination.
Signing out, session expiry, disable, or loss of effective assignment makes
the old writer ineligible immediately. Claim verifies the holder's effective
authorization under the shared transaction and may issue a newer fence even
if the unrenewable lease's deadline is still in the future. Revoking an
overlapping assignment leaves any other valid grant effective.

An open live stream is the canonical event source for that match. It stores
the same shot, Vom, and phase event types used by the tournament engine. Both
live and final reducers use the same canonical scoring rules and contribution
helpers. Start freezes participants under the existing roster/setup lock order,
records the match start, and transitions a published pod tournament to pod play
when appropriate. Finalize reads the effective stream once, materializes one immutable
revision with frozen participants, updates official statistics and progression,
and switches the source. A sequential administrator handoff can checkpoint an
in-progress stream for the existing correction/import workflow. Guard against
reopening a finalized session or submitting a live command after ownership has
changed. No migration of the completed 2026 scorecards is required.

Keep the match's scoring source separate from its active lease. Release or
expiry of a live lease frees a successor to resume the same open stream.
An Excel import or administrator result command must verify the current source
and use the audited handoff before replacing an open stream, even when its
lease has expired. An unchanged workbook reimport requires no writer.

## Public projection

Publish a compact match checkpoint for each accepted action, identified by
tournament version and containing match status, participants reference,
summary, statistics references or deltas, and the exact event-stream cutoff.
Use an indexed predecessor lookup to resolve the most recent checkpoint for
each match at an exact activated tournament version. A match detail read uses
only the effective events as of that checkpoint. Store stable topology,
rosters, and other unchanged tournament payloads once per lifecycle change.
Scope lookup to the baseline referenced by the requested projection. If an
older projection is deliberately reactivated, the next publication builds a
new baseline from authoritative sources and allocates a new monotonic version.
It cannot inherit checkpoints from an unrelated interval of versions.
Snapshot immutability requires immutable checkpoint references and immutable
historical void boundaries. Store changes to aggregate values by subject or
as bounded deltas, to avoid rewriting all event or match payloads on a tap.

For live-enabled tournaments, route setup, roster, workbook, and progression
publication through a compatible baseline or checkpoint writer. Its baseline
must carry forward every open stream's pinned source and represent removals
explicitly. An enabled tournament needs a coherent baseline before its first
live command. Compile a public response from one explicit version across
discovery, tournament, teams, matches, statistics, standings, and bracket.
Keep the existing response shape. Exact historical reads and match lookup for
comments must continue to work, including versions from before enablement.
Pin the workbook export to the same version or a repeatable read of canonical
sources. Guard legacy imports with the existing administrative boundaries.

Use the existing projection version counter and active pointer. Add a storage
format discriminator and checkpoint tables through a new migration. Extend
the deferred activation guard to validate the checkpoint baseline, pinned
references, and activation audit for the new format. The existing payload
and audit checks still apply to versions written in the released format.
Deploy a dual-format reader before enabling the new writer. Turning off scorer
mutations leaves that reader available for already-published versions.

In the same transaction, commit accepted command, effective events, audit,
receipt, changed statistics, coherent version records and public head. Only
Finalize (and explicit administrator lifecycle commands) changes official
standings or bracket progression. Use the existing tournament advisory key in
shared mode for an ordinary score, mode change, or Undo. Start, Finalize,
workbook apply, and administrator commands that mutate tournament state use
the existing exclusive mode. Choose the mode before acquiring the tournament
lock. Acquire match locks after the tournament gate and serialize public
publication on the separate projection-head row last. A command holding the
shared gate can prepare a match update in parallel with other matches. Once it
locks the head, it must incorporate all newly published predecessors before
installing its own version. Use `READ COMMITTED` with explicit lock and
version checks in the live command path so that the read after acquiring the
head lock observes the latest committed predecessor. Compute and retain one
aggregate delta per changed subject, applying it against the pinned head under
that lock. Heartbeats use only the serialized match lease path
and acquire no tournament lock. After commit, the existing listener sends one
`tournament.updated` event and one `match.updated` event per changed match.
They use the existing `id`, `occurredAt`, `tournamentId`, `projectionVersion`
and `version` fields, with `matchId` only on the match event. All events for
the commit carry the same activated version. Clients refresh pinned HTTP
resources and rediscover after reconnect or discontinuity. If a pinned match
read returns 404, check the tournament at that version to distinguish a missing
version from a match absent in that snapshot. A pinned read never substitutes
another version. A rolled-back command leaves the old head and has no
accepted receipt or notification.

## Workbook snapshots

Generate an immutable `.xlsx` from frozen participants and canonical
occurrences at one selected version. A logical row can hold a shot or Vom;
when replaying workbook-origin history, preserve its source row grouping if an
attempt and Vom shared one row. Put phase transitions in explicit metadata
with stable IDs and relative sequence. Rows preserve logical occurrence ID,
side, team, player, roster membership, phase, round, sequence, and turn. Sheet
names, row positions, and formulas are presentation attributes.

Keep the v1 parser for old artifacts. V2 declares layout and used row bounds in
the registered generation manifest, checks metadata and XLSX resource limits
before expansion, and extends formula, validation, style, and print ranges to
cover the data. Derive shooter/formula attribution from the actual player IDs
or cells, because a scorer can change the suggested shooter. Fail clearly if
workbook format or safety limits are exceeded. Never silently truncate.

Compare normalized rows and phase metadata with the immutable generation
fingerprint for the pinned canonical source. An unchanged download reimports
as a no-op, even if a newer score already exists. An edited stale export must
conflict rather than overwrite newer activity. A valid edited export requires
administrator preview and the Excel or correction writer, and creates one
audited revision. Validate or discard mismatching uploaded metadata and never
let edited hidden fields assign another player or override phase identity
without reconciliation. Missing sheets retain their existing non-destructive
behavior.

## Qualification

The spike compares cumulative copies and cutoff-based storage under eight
simultaneous matches and a single long match. Capture command p50/p95/p99,
lock wait, pinned-read latency, writes, and storage growth under doubled
workloads. Fixture coverage includes all score markers, two overtimes with
redemption, undo across a phase boundary, tied finalize, resume, and exact
projection reads after a newer version commits. The release test also covers
lost finalize, duplicate/mismatched commands, revocation and stale fences,
failure before commit, and mixed Excel/live snapshot round trips.

Provisional local budgets for the production-shaped vertical slice are
250 ms p95 and 500 ms p99 for a command transaction under eight active
matches. Target public delivery is 2 s p95 tap-to-visible in the release
environment. Doubling a long scorecard should grow inserted rows roughly in
proportion to accepted commands (at most 2.2× after baseline subtraction).
The isolated storage benchmark can reject an unsuitable design. Final
application and deployment budgets need the full pipeline with production-
shaped statistics and public read traffic on Raspberry Pi-class hardware.

### Storage benchmark

The benchmark ran on local PostgreSQL 17.11 and Node.js 22.22.3 on an Apple
M5 Pro with 15 CPU cores and 24 GiB of RAM. It used a 63-match field, eight
simultaneous matches with 24 occurrences each, and another 192 events in a
single long scorecard. The two workloads produced 384 accepted commands.
Both models served coherent historical and final pinned reads. The shared
gate blocked an exclusive lifecycle writer until the shared transaction
released its lock.

| Measurement | Cumulative copies | Append-only checkpoints |
| --- | ---: | ---: |
| Inserted rows | 49,728 | 1,536 |
| Logical bytes | 14,057,073 | 317,535 |
| Relation bytes | 17,047,552 | 811,008 |
| Inserted rows after doubling the workload | 3.43× | 2.00× |
| Command latency p50 / p95 / p99 | 18.97 / 119.43 / 131.58 ms | 12.74 / 14.41 / 19.29 ms |
| Tournament gate wait p50 / p95 / p99 | 0.38 / 104.52 / 114.81 ms | 0.09 / 0.19 / 0.22 ms |
| Match lock wait p95 | 0.24 ms | 0.16 ms |
| Projection head wait p95 | 0.27 ms | 1.14 ms |
| Pinned read latency p50 / p95 / p99 | 0.66 / 1.25 / 1.25 ms | 2.96 / 4.31 / 4.31 ms |

The measured run added 10 ms under the authoritative lock in both designs to
model slower work in the serialized section. It isolates the
contention benefit of moving work outside the tournament lock. The prototype
uses synthetic scoring rows and compact projection checkpoints, so these
numbers are design evidence for the storage decision. Release qualification
needs the integrated statistics, projection, and realtime pipeline.

Run from `backend/` with an explicitly disposable loopback database:

```bash
LIVE_SCORING_BENCHMARK=1 \
LIVE_SCORING_BENCHMARK_EVENTS_PER_MATCH=24 \
LIVE_SCORING_BENCHMARK_LONG_GAME_EVENTS=192 \
LIVE_SCORING_BENCHMARK_IN_LOCK_DELAY_MS=10 \
TEST_DATABASE_URL="$RUSKI_DISPOSABLE_BENCHMARK_URL" \
npm test -- --runTestsByPath src/tournament-engine/qualification/live-scoring-benchmark.spec.ts
```

Omit the delay setting to measure the local SQL path at native speed. The
command uses an isolated schema and removes it after the run.
