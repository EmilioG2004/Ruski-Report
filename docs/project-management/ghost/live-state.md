# Reading committed live scoring state for GHOST

[Issue #73](https://github.com/EmilioG2004/Ruski-Report/issues/73) · [Reader](../../../backend/src/ghost/live/reader.ts) · [Synthetic matches](../../../backend/src/ghost/live/reader.spec.ts) · [M7 scoring decisions](../../decisions/0008-live-scoring-command-materialization.md)

`readGhostLiveState(input)` is a pure function for private analysis after commit. It has no database, writer, HTTP or publication dependency. M7 remains responsible for all official scores, turn changes, adjudication and results. The reader returns either `{ available: true, state, timeline }` or `{ available: false, reason }`. It issues no predictions.

## Assemble one coherent input

| Field | Required source |
| --- | --- |
| `history` | [Start history](history.md) from the first committed Start receipt, with both teams and all four frozen roster memberships. Historical summaries cannot substitute for it. |
| `projection` | The exact activated match publication. Use internal tournament, match, team and session IDs. Include projection version, session version, scoring source, status, score availability and both scores. The final revision ID stays null while live. |
| `session` | Matching M7 session ID, tournament, match, status, session version, projection version and finalized revision ID at that publication. |
| `commands` | Accepted actions through the pinned version in server sequence order, each with the server occurrence time and immutable receipt. Include undone commands and the Undo commands. |
| `effectiveEvents` | The independent, ordered result of `readEffectiveLiveScoringEvents(executor, sessionId, sessionVersion)` at that exact cutoff. |

The session version advances by one per accepted command. Projection versions can jump when other matches publish. Bind the selected match to its own publication. Never take the latest session or a tournament-wide projection advanced by an unrelated match as a substitute. Identical retries count once. Gaps, conflicting retries, inconsistent rosters, scores, receipts or event sequences make the read unavailable.

The reader replays each action through the M7 state machine and compares each resulting state with the receipt. It also checks the effective occurrences independently after applying voids. A handoff, operator correction, unsupported legacy source, missing score or final total without events cannot establish the current live phase.

## Interpret a snapshot

- All pairs follow ascending stable team ID, matching `pregameAtStart`. `cups` and `attempts` are cumulative. `remainingCups[i]` counts opposing cups still to clear for that team. Start at ten. Only an explicit overtime starts a new six-cup rack. Redemption stays on the current rack.
- Guy2Guy has a confirmed 0–0 score with no opener selected. A suggestion is distinct from the recorded shooter. Di and Tri each add one miss and two or three cups. Guy is one miss. Vom adds no attempt. Read the canonical turn and phase independently.
- In Redemption, both players on the selected team are eligible if only their opponent has cleared the rack. A make retains the shooter, a miss removes that player and clearing the rack ends eligibility. Withhold a read if a manual selection conflicts with the rack or an ineligible player shoots. A later Undo can restore eligibility. The earlier ambiguous snapshot remains flagged in the timeline.
- Each command retains its own IDs, versions and phase. Undo restores the prior effective state while preserving earlier snapshots. Only a finalized snapshot can carry the winner and revision. The output excludes display names, raw rosters and receipts. Treat the remaining identifiers as private.

## Checkpoint integration

Use the first committed boundary for Start, 10 each or 20 each under [protocol v1](evaluation-v1.md). The [offline audit](../../../scripts/ghost/prospective.cjs) accepts the timeline interleaved with actual issue records. An Undo cannot change an earlier forecast or create a second opportunity. A skipped 10–10 boundary still permits a later 20–20 boundary. Replaying a timeline alone provides no proof that a forecast was issued.

[The next comparison](https://github.com/EmilioG2004/Ruski-Report/issues/74) can use these states for the regulation lead models. [Private capture](https://github.com/EmilioG2004/Ruski-Report/issues/76) still needs to supply the exact post-commit inputs, verify freshness at issue time, record unavailable reads, and measure overhead independently of scoring. Keep the reader outside the scoring transaction and never log raw inputs. No public projection or existing workbook path changes here.

Run the [synthetic checks](README.md#run-the-backtest-checks) or use `npm test -- --runTestsByPath src/ghost/live/reader.spec.ts` in `backend`.
