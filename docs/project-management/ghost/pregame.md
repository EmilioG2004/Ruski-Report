# GHOST pregame comparison

[Issue #72](https://github.com/EmilioG2004/Ruski-Report/issues/72) · [Aggregate results](pregame-results.json) · [Rating functions](../../../backend/src/ghost/pregame/index.ts) · [Evaluation protocol](evaluation-v1.md)

**Use 50/50 as the private pregame reference.** Keep the shooting rule as a comparator. The fitted model improved Brier loss by only 0.0011 against neutral on 11 playoff games. Its coefficient went in the opposite direction from the shooting advantage. There is too little evidence to favor weaker shooters, deploy a fitted coefficient or show public pregame percentages.

## What the archive can tell us

The [historical replay](README.md) reconciles 22 earlier scorecards to the partial summary. Freeze the player and pair counts there. The pool was 375 makes on 1,484 attempts, or 25.27%. Of 37 subsequent results, 34 had scorecards. One repeated pairing and one unresolved roster left **32 games across 29 teams** for every method. The frozen prototype retains its original inputs, including older seasons. Only the new ratings limit themselves to reconciled counts from the early snapshot.

There is no reliable ordering within either workbook batch. The [archive adapter](../../../scripts/ghost/pregame-archive.cjs) uses the existing local alias checks and requires agreement between each pair and its box score. It does not invent server timestamps or cross-season identities. One ambiguous rematch makes the stage of a prior game unreliable. For the 32 comparison games, require unique pairings and consistent pod membership and bracket labels. Use **21 pod outcomes to fit one slope**, then evaluate on **11 playoff outcomes**. Keep all shooting features fixed at the earlier snapshot even for the playoffs.

These games have already appeared in exploratory work. This split holds playoff labels out of the fit, but cannot establish prospective performance. No future validation tournament was used.

### Playoff comparison with a fitted slope

| Method on the same 11 games | Brier ↓ | Log loss ↓ | Calibration gap ↓ | Brier gain vs 50/50 | Gain vs shooting | Joint lower bound |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 50/50 | 0.2500 | 0.6931 | 0.0455 | — | — | — |
| 60/40 shooting | 0.2691 | 0.7320 | 0.1455 | — | — | — |
| Frozen prototype | 0.2646 | 0.7176 | 0.3072 | −0.0146 | +0.0045 | −0.1078 |
| Pooled shooting, fitted | 0.2489 | 0.6909 | 0.0215 | +0.0011 | +0.0202 | −0.0605 |
| Same slope with pair effect | 0.2486 | 0.6904 | 0.0189 | +0.0014 | +0.0205 | −0.0617 |

The [comparison](../../../scripts/ghost/pregame.cjs) fits a no-intercept logistic model on the team rate difference divided by 0.10, with a unit L2 penalty on that scaled coefficient. The equivalent slope on the raw difference was −2.407783. The pair experiment changes only the input. Each fitted variant picked 6 of 11 winners.

### Fixed comparison across all 32 games

For this separate descriptive check, fix the logistic slope at `ln(1.5) / 0.10`. A ten percentage point difference gives the better shooting team 60%. No outcomes fit this reference.

| Method on the same 32 games | Brier ↓ | Log loss ↓ | Calibration gap ↓ | Brier gain vs 50/50 | Gain vs shooting | Joint lower bound |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 50/50 | 0.2500 | 0.6931 | 0.0000 | — | — | — |
| 60/40 shooting | 0.2706 | 0.7351 | 0.2063 | — | — | — |
| Frozen prototype | 0.2740 | 0.7466 | 0.2044 | −0.0240 | −0.0034 | −0.0906 |
| Pooled shooting, fixed | 0.2556 | 0.7043 | 0.0581 | −0.0056 | +0.0150 | −0.0205 |
| Same slope with pair effect | 0.2564 | 0.7059 | 0.0610 | −0.0064 | +0.0142 | −0.0230 |

Lower losses and calibration gaps are better. A positive gain favors the candidate. The gap averages absolute differences between favorite confidence and win rate in the protocol's broad bins, weighted by game count. A tie uses the first side in the archive. A zero gap on this sample gives no evidence of predictive skill. Sparse bin details stay private.

The [paired calculation](../../../scripts/ghost/paired.py) resamples whole games 10,000 times with the same indices for both baselines, using Python 3.12 and seed 69. The lower bound is the 167th smallest draw of the weaker gain. Repeated teams make this approximate. Both fitted variants fall short of a 0.010 gain over neutral and have negative lower bounds. The 40-game minimum applies to scored games across the tournament at one checkpoint. A player needs **zero** prior games to enter.

## How to rate a new lineup

Use [history at Start](history.md) with a single pool cutoff for each fold. Recompute the pool from verified earlier finals for the next fold. For a prospective trial freeze the pool before registration while allowing individual records to update from verified finals before each Start. `pregameAtStart` orders the teams by ascending internal ID to match the [live reader](live-state.md). `pregameFeatures` preserves caller order for replay. Keep the prototype prediction and winner aligned with that order.

1. Set μ to verified makes divided by attempts. Use 0.248 only when the pool is empty. Each player gets `(makes + 30 × μ) / (attempts + 30)`. With the fallback, 4 of 10 gives 28.6%. A zero-attempt player starts at μ. No class-year bonus or penalty applies.
2. Average the two rates. The fixed shooting rule gives the higher team 60%, its opponent 40%, or both 50% on a tie. For the logistic model predict `1 / (1 + exp(−slope × (rateA − rateB)))` and return the complement for B.
3. Keep individual histories when partners change. A replacement brings only their own record. Use verified local attempts when an older identity is uncertain. Missing pair history gives a zero adjustment.

The archive has 12 games with at least one lineup where both players had zero attempts at the cutoff. The fixed pooled reference scored 0.2550 Brier and 0.7032 log loss, versus 0.2717 and 0.7371 for the shooting rule. These counts cannot identify actual freshmen. No mixed or new veteran partnerships qualified. Historical replacement and identity decisions were unavailable. Suppress small groups and revealing complements. Groups can overlap.

### One change at a time

| Factor | Experiment | Evidence |
| --- | --- | --- |
| Season age | Weight personal counts by `0.5 ^ age` with age supplied by tournament ID relative to the cutoff. | No verified cross-season links. Reject missing ages. |
| Playoff | Give known playoff attempts and makes weight 1.4, leaving pod play at 1. | No reliable prior playoff split. Reject missing breakdowns. |
| Pair | Add `0.2 × (jointMakes − jointAttempts × teamRate) / (jointAttempts + 60)` for a returning pair. | Reconciled earlier pairs only. No consistent gain across the two comparisons. |

The [synthetic tests](../../../backend/src/ghost/pregame/index.spec.ts) exercise all three factors independently, including the two that the archive cannot measure. As a numerical check with μ = 25%, give one player 4/10 a season ago and 3/10 in a recent playoff alongside a partner at 2/10. The unweighted team rate is 26.375%. Changing only age gives 25.764%, only playoff weight gives 26.242%, and only the shared 5/20 gives 26.306%. Each leaves the simple comparator unchanged. These examples check arithmetic only.

## Reproduce locally

Use the [reviewed archive prerequisites](README.md#reproduce-the-analysis), Node 22 and Python 3.12. From the repository root run the following commands. The script verifies the original replay first and emits aggregates only.

```sh
(cd backend && npm run build)
node scripts/ghost/ghost-replay.cjs "$HOME/Downloads/ruski_bets" "$PWD" --pregame > /tmp/ghost-pregame.json
cmp docs/project-management/ghost/pregame-results.json /tmp/ghost-pregame.json
```
