# Exploring the published bracket

[Issue #82](https://github.com/EmilioG2004/Ruski-Report/issues/82) asks which opponents a team could face. **Recommend the deterministic explorer. Defer title probabilities.** Published slots and official winners are sufficient to answer the first question. The synthetic pilot has no approved head-to-head model for an unplayed matchup. A lead estimate taken partway through a game cannot answer that question.

## Spectator experience

Open **Tournament → Bracket → Explore team paths**. Choose a team to see each round it played or could reach. A bye advances the named team automatically. A loss ends the path. For a team that still needs a win, later rounds say “If they advance”. The order of possible opponents follows effective seeding and carries no claim about their chances.

The [read-only index](../../../Ruski%20Report/Models/Public/PublicBracketPaths.swift) consumes one existing public tournament detail. It never assigns a slot, changes progression or requests a prediction.

- Follow published `match_winner` references by bracket node ID. A correction may change the linked game ID and the winner. Only the current link contributes. Seed overrides affect labels and sorting. No matchup is inferred from rank, pod, game number or team name.
- A completed game supplies its official winner even with an unavailable score. A forfeit supplies the named winner. A postponement leaves both teams possible. Cancellation ends both paths at that game and leaves the downstream opponent undecided. A TBD slot supplies no invented opponent.
- Recompute from the new projection after a correction. The selected team is scoped to its tournament. A missing bracket, inconsistent game version, invalid winner link or disconnected draw suppresses the explorer without changing the original bracket display.

## Synthetic examples

The [unit fixture](../../../Ruski%20ReportTests/Tournament/PublicBracketPathsTests.swift) includes six teams in eight slots, with two byes. Alpha's effective seed is 1 after an override. Its semifinal receives the winner of Delta against Echo. The opposite half contains Bravo, Charlie and Foxtrot.

| Published state | Alpha's semifinal | Later effect |
| --- | --- | --- |
| Delta and Echo still playing | Delta or Echo | Bravo, Charlie or Foxtrot could meet Alpha in the final |
| Delta wins with no recorded score | Delta | Echo's path ends |
| Next projection corrects the winner to Echo | Echo | Delta drops out of Bravo's possible final opponents |
| Delta forfeits to Echo | Echo | The forfeit requires no invented score |
| Game cancelled without a winner | To be determined | Neither cancelled entrant advances |

The suite also maps the v2 DTO fixture with a published bye, unresolved winner reference and corrected slot. It rejects cross-tournament data, mismatched versions, stale assignments and duplicate source edges. The [Simulator exercise](../../../Ruski%20ReportUITests/PublicBracketPathsUITests.swift) switches between teams in a separate four-team draw and checks the possible opponents in the final.

## Conditions for a later model

[Prospective validation](https://github.com/EmilioG2004/Ruski-Report/issues/77) must first approve head-to-head estimates for the relevant pregame state. Only then consider propagating probabilities through unresolved pairs. Fix completed winners and allocate a bye entirely to its recipient. Suppress incomplete or cancelled branches until resolved. Require the resulting championship probabilities to sum to one on a complete draw and rerun after corrections. No probability propagation or public forecast is included here.

See the [simulator screenshots](match-insights.md#simulator-evidence) for a live semifinal and its two possible final opponents.
