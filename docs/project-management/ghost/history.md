# GHOST history at Start

[History adapter](../../../backend/src/ghost/history.ts) · [Synthetic examples](../../../backend/src/ghost/history.spec.ts) · [Prospective protocol](evaluation-v1.md)

The adapter takes a frozen lineup and a read-only slice of canonical match revisions. It returns the information that a rating model could have used at the instant the game began. It does no fitting, network access or scoring writes.

## Prepare the input

Call `buildGhostHistory` with a `GhostHistoryRequest`. Use the stable internal tournament and match UUIDs throughout. Load a coherent history from a trusted source. Keep names, raw receipts, credentials and individual histories out of logs.

| Input | Contract |
| --- | --- |
| `target.kind = "start"` | Supply the committed Start receipt for this tournament and match. The adapter reads the roster frozen at the accepted version, session, projection, Guy2Guy phase and confirmed 0–0 state. Missing participants or membership IDs make it unavailable. Later commands cannot substitute for Start. |
| `target.kind = "replay"` | Supply the actual teams from the revision and its ID and source adapter. Use this path for completed Excel imports, legacy data, corrections and historical games. A replay never becomes an issued forecast. |
| `startOrder` | Exclusive cutoff for prior results, revisions and identity decisions. The Start receipt supplies the current roster. Neither the current match nor a simultaneous unfinished game provides prior attempts. |
| `poolBefore` | Exclusive cutoff for the league-wide counts. Freeze this before a new trial or development fold. It cannot be later than Start. |
| `history` | Project the fields of each committed canonical activation, including original team and player IDs and effective events, plus stage, `commitOrder` and `attemptSource`. Supply earlier versions when a correction crosses either cutoff. Exclude rehearsals and unapproved sources. |
| `identities` | Time-ordered decisions for a tournament and player. A verified link uses the same opaque person UUID for each confirmed appearance. A withdrawn link becomes uncertain. Supply an empty list when no registry exists. |

All orders must be positive safe integers from **one comparable server-observed ordering**. Give simultaneous members of an atomic batch the same order. A revision creation time, sheet position, client timestamp, sequence within a match or projection number from a different tournament cannot establish commit order. The adapter does not create this ordering. Capture it at the trusted source or use a consistent set of previously frozen observations. When the order cannot be established, withhold that history from prospective use. The caller must bind each receipt to its actual match and supply only evidence available at the cutoff. Never infer a person link from a name.

## Interpret the result

- The two cutoffs are independent. A first-year player can acquire a verified prior game during the tournament while the registered pool stays fixed. A correction can change the player counts for a later Start without changing the frozen pool.
- Read the most recent revision strictly before each cutoff **before** checking final status. A cancellation supersedes a prior final. Rematches remain distinct. The adapter records the source revisions and keeps one match entry even when both sides contain participating players.
- `verifiedGames` covers complete canonical cards with recorded shots. `missingGames` and `reconstructedGames` never add attempts. A non-shooter on a verified card has zero attempts. An unknown card gives null individual counts in the match detail. Pool and personal `makes` and `attempts` sum only verified evidence.
- `priorGames` and `pairGames` describe participation. Use `verifiedPairGames` to distinguish reliable joint history. A substitute brings their own record. A returning player can keep local history even if the cross-season link is uncertain. Two veterans on a new team start without a shared record.
- An invalid target returns `available: false`. Conflicting source records, invalid history or inconsistent attribution raise an error. Keep the predictor off the scoring transaction. Treat failures as unavailable inputs and record an aggregate reason.
- Verify each link and observation independently before feeding a real trial. This adapter introduces no person registry, database migration, scoring endpoint or live capture. Existing 2026 reads and the full-workbook uploader use their original paths.

## Verify locally

Use Node 22 and install the backend’s locked development dependencies. The focused tests use synthetic IDs and events only.

```sh
cd backend
npm ci --ignore-scripts --no-audit --no-fund
npm run lint
npm run build
npm test -- --runTestsByPath src/ghost/history.spec.ts
```
