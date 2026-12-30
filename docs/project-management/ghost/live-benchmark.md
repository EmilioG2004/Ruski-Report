# GHOST live model benchmark

[Issue #74](https://github.com/EmilioG2004/Ruski-Report/issues/74) · [Aggregate results](live-results.json) · [Frozen baseline](../../../backend/src/ghost/live/baseline.ts) · [Synthetic inference fixtures](../../../scripts/ghost/integration/live-fixtures.json)

**Use the cup lead as the private live benchmark.** It beat a fixed 60% favorite on average squared probability error at both checkpoints. No additional feature consistently improved it. At ten attempts the fixed rule had lower log loss, a warning that the fitted model can be overconfident. All paired lower bounds for improvements over the baselines were negative. Keep public predictions off.

## Same games, same point in play

Each cell gives **Brier score / log loss / weighted calibration gap**. Lower is better for all three. The first two scores measure probability error. Log loss penalizes confident mistakes particularly heavily. The gap measures how closely favorite probabilities match observed win rates in the three [protocol bins](evaluation-v1.md#score-against-fixed-alternatives). An even forecast assigns the first side on ties. A zero gap on a balanced sample says little about predictive skill.

| Method | 10 attempts each, 32 games | 20 attempts each, 31 games |
| --- | ---: | ---: |
| Always 50/50 | 0.2500 / 0.6931 / 0.0000 | 0.2500 / 0.6931 / 0.0161 |
| Fixed 60% for the leader | 0.2138 / 0.6198 / 0.1438 | 0.2319 / 0.6566 / 0.0677 |
| Fitted lead alone | 0.2024 / 0.6406 / 0.0546 | 0.2167 / 0.6162 / 0.0696 |
| Lead plus remaining cups | 0.2023 / 0.6442 / 0.0558 | 0.2175 / 0.6181 / 0.0749 |
| Lead adjusted for rack progress | 0.2020 / 0.6642 / 0.0597 | 0.2178 / 0.6188 / 0.0762 |
| Lead plus full prototype pregame weight | 0.2380 / 0.7043 / 0.1668 | 0.2400 / 0.6992 / 0.1854 |

At ten attempts the largest gain over lead alone was **0.00036**, far below the v1 target of 0.010. At twenty attempts both remaining-cup variants worsened the score. The pregame comparison at Start is [reported separately](pregame.md).

### Would a smaller pregame contribution help?

The original prototype provides forecasts frozen at the early snapshot. It cannot supply a trustworthy pregame estimate for a game already in that snapshot. For this second comparison, use only the later pod results to learn a single weight for the prototype's log odds, retaining the same frozen lead slopes. Score on the same 11 later playoff games for each method.

| Method | 10 attempts each | 20 attempts each |
| --- | ---: | ---: |
| Always 50/50 | 0.2500 / 0.6931 / 0.0455 | 0.2500 / 0.6931 / 0.0455 |
| Fixed 60% for the leader | 0.2473 / 0.6877 / 0.0182 | 0.1945 / 0.5808 / 0.2364 |
| Fitted lead alone | 0.2842 / 0.8242 / 0.1459 | 0.1739 / 0.5414 / 0.1350 |
| Full pregame weight | 0.2861 / 0.8763 / 0.3128 | 0.1864 / 0.5921 / 0.2021 |
| Learned pregame weight | 0.2865 / 0.8252 / 0.2271 | 0.1798 / 0.5462 / 0.2879 |

The learned weights were −0.102 on 21 pod games and −0.267 on 20. Compared with full weight, the Brier gains were −0.00045 and +0.00659, with lower bounds of −0.0952 and −0.0707. Neither estimate supports reversing pregame favorites. At twenty attempts the learned blend picked ten winners out of eleven, yet its probability errors and calibration were worse than lead alone. The playoff games are a subset of the main comparison.

## Data boundaries and uncertainty

- The [archive](../../../scripts/ghost/live-archive.cjs) uses two coarse boundaries, snapshot membership and the transition from pod play to playoffs. It requires unique later pairings with matching pod and bracket metadata. Every game stays together. No order within a batch is inferred. For native development, [splitGames](../../../scripts/ghost/live.cjs) uses comparable server orders, rejects duplicate match keys and excludes any result still open at a training cutoff.
- Of 22 earlier scorecards, 22 and 19 qualified for fitting at ten and twenty attempts respectively. Of 37 later games, three had no scorecard, one was an ambiguous rematch and one failed roster matching. The later cohort had 29 teams. The checkpoints covered 32/32 and 31/32 matched games, or 32/37 and 31/37 of all later results. Both playoff comparisons covered 11/11 games. These figures describe archive availability. No live forecasts were issued and the future validation tournament was untouched.
- The old replay requires a subsequent shot from both sides, a clear final winner and both scores below ten at the checkpoint. This can select on future play. Mirrored rows cannot prove the precise simultaneous boundary, phase or turn. The comparison preserves the original population for reproducibility. The native reader uses only committed information at the first boundary. No future validation tournament was used.
- Each match has unit weight within its checkpoint. [Paired comparisons](../../../scripts/ghost/live-metrics.cjs) use Python 3.12, seed 69 and 10,000 resamples of whole matches. Within each draw take the smallest mean Brier gain against the reference columns. The 167th smallest such gain is the joint lower bound. Positive gains favor the new method. Sparse cells and identifiable results stay private.
- In the JSON, each feature's gains follow neutral, fixed leader and fitted lead order. The lead diagnostic compares against the first two. The direct blend diagnostic compares learned against full weight. The lead gains against the fixed rule were 0.01136 and 0.01521, with joint lower bounds of −0.05886 and −0.04001. Repeated teams make these bounds approximate. The sensitivity check removes all games involving one team at a time. It reports the worst gain across omissions and comparators, or null if any retained group is below ten or identity is missing.

The worst gain for lead alone after removing one team was −0.00155 at ten attempts and +0.00487 at twenty. The later checkpoint held up better to this check. Both sample sizes remain below 40 scored matches and the historical filters prevent any release decision.

## Model and handoff

For team A use `lead = cupsA − cupsB`. Fit one coefficient β per checkpoint by minimizing summed logistic loss plus `β² / 2` without an intercept. Freeze β at 0.6686171008933429 and 0.5546429145318775 for ten and twenty respectively. Compute `p(A) = 1 / (1 + exp(−β × lead))` and `p(B) = 1 − p(A)`. At a one-cup lead this yields 66.1% and 63.5%. These values describe a development model.

Add only one term `γ × feature` to those fixed log odds at a time. Every learned γ uses the same unit penalty. Let rA and rB denote opposing cups remaining for A and B to clear. The legacy replay assumes a regulation rack where both cumulative totals remain below ten.

| Feature | Definition and limits |
| --- | --- |
| Remaining cups | `ln(1 + rB) − ln(1 + rA)`. A plain difference would simply duplicate the lead. |
| Rack progress | `lead × (1 − (rA + rB) / 20)`. This lets the value of a lead vary as cups disappear. |
| Possession | +1 for A's recorded turn, −1 for B's. The next shooter is unknown. |
| Shot within turn | Multiply the observed shot number by that turn sign. A shooter suggestion never establishes possession. |
| Phase | A separate lead adjustment outside normal play, exercised only on synthetic examples. The supported v1 phase is constant. |
| Pregame | Log odds of the frozen prototype forecast, with γ fixed to one or learned from earlier pod results. |

Turn and phase inputs are unavailable in the archive. Their null coefficients mean unmeasured. Tests exercise their arithmetic and reversal on synthetic data. No live estimates are exported for those experimental phases.

For [#76](https://github.com/EmilioG2004/Ruski-Report/issues/76), call `liveBaselines(read, checkpoint)` with an exact [M7 read](live-state.md) after commit. Use the three complementary pairs in the returned order. The first exact 10–10 or 20–20 shot must be current, normal, in progress, partial and below ten cups each. Unequal attempts, a skipped first crossing, an old trigger, Redemption and overtime cannot yield a bundle. An Undo never reopens a checkpoint. Evaluate twenty independently even when ten was skipped.

The pilot must still check freshness atomically and issue at most once per checkpoint. Keep the fitted lead as a comparator. The [prospective release requirements](evaluation-v1.md#decision-rules) still apply. Register a distinct candidate or mark that checkpoint untested before any real trial.

## Reproduce

Use the [pinned archive prerequisites](README.md#reproduce-the-analysis), Node 22 and Python 3.12. The command verifies the original replay and frozen slopes before emitting aggregates. The [synthetic checks](README.md#run-the-backtest-checks) need no workbooks.

```sh
(cd backend && npm run build)
node scripts/ghost/ghost-replay.cjs "$HOME/Downloads/ruski_bets" "$PWD" --live > /tmp/ghost-live.json
cmp docs/project-management/ghost/live-results.json /tmp/ghost-live.json
```
