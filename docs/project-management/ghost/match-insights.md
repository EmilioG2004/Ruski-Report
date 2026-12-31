# Match shooting and game flow

[Issue #78](https://github.com/EmilioG2004/Ruski-Report/issues/78) adds two sections to **Game → Overview** on canonical Match Detail. Both work with forecasting disabled. The official result and historical participants come from that same match publication.

## Shooting and lineup history

Shooting is makes divided by recorded attempts. A team that missed all five attempts shows 0% with the count. A measured 0 of 0 shows “No attempts”. An absent or inconsistent team total shows “Shooting unavailable”. A scheduled, cancelled, postponed, forfeited or unrecorded game contributes no current shooting rate. A bye has no game to measure.

The comparison covers **other recorded finals with the same two players on the same team in this tournament**. It reflects the tournament at the displayed version. A later playoff rematch can contribute to an earlier game's comparison when viewing both in a newer publication. The comparison is for spectators and cannot be used as a pregame model input.

- [Publication](../../../backend/src/tournament-engine/public-projection/matchup-history.ts) groups by stable public team and player IDs, regardless of slot order or display names. It uses the active revisions, excludes replaced matches and subtracts the displayed match. It pools makes and attempts across measured finals, never averaging percentages. A roster replacement starts a different sample.
- The v2 match detail may contain `matchupHistory`. Each row includes only `teamId`, `games`, `makes` and `attempts`. Zero games means no other recorded finals with usable totals. Missing rows are unavailable. No private linkage, cross-season inference or scorekeeper credentials are needed.
- Canonical publication computes the index once. Live updates inherit only exact frozen lineup matches. Finalization and corrections rebuild the comparison. The existing public match visibility, match ID and projection checks apply. The client issues no extra history request and does not copy data between games or tournaments.
- Previously stored publications remain unchanged and readable. They may lack the comparison. The v1 archive and workbook upload are untouched.

## Game flow

The [Swift calculation](../../../Ruski%20Report/Models/Public/PublicMatchInsights.swift) uses the published cup effects in effective event order. Excluded shots stay excluded after Undo. A correction replaces the entire calculation.

| Metric | Meaning |
| --- | --- |
| Lead changes | A different team takes the lead. The first lead and ties do not count. |
| Longest scoring run | The most unanswered cups for each team. A miss that scores no cups leaves a run intact. |
| Largest deficit overcome | The largest number of cups the verified final winner trailed by. A winner who never trailed is identified explicitly. |

Di and Tri contribute their official cup effects while remaining single misses for shooting. The app withholds game flow for unknown order, missing turn or phase information, conflicting totals or an unresolved result at final. Verified shooting remains available independently. Neither section implies player causality, a win probability or a model evaluation.

## Verification

The backend checks use disposable PostgreSQL, including migration and legacy backfill tests. The fixture exercises a native shot, Undo, correction and pinned reads. The app tests cover the optional v2 payload, filtering by team, versioned refresh, unsupported matches, long names and accessibility text. The [bracket explorer](bracket-paths.md) uses the same published tournament identity and follows official advancement.

## Simulator evidence

The synthetic final shows a 6–4 result after the Red Rockets recovered from a two-cup deficit. The bracket example uses a separate semifinal with two possible opponents in the final. Both features were exercised on iPhone SE (3rd generation) and iPhone 17 Pro Max simulators. These captures are from the larger display.

| Shooting and lineup history | Game flow | Team path |
| --- | --- | --- |
| ![Shooting and attempts in a synthetic final](simulator/shooting.png) | ![One lead change, scoring runs and a two-cup comeback](simulator/game-flow.png) | ![A live semifinal and two possible finalists](simulator/team-path.png) |
