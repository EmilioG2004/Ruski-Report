# GHOST for Ruski Report

**Release proposal · December 30, 2026**

Track delivery in [M8](https://github.com/EmilioG2004/Ruski-Report/milestone/8) and [epic #68](https://github.com/EmilioG2004/Ruski-Report/issues/68). See the [aggregate results](replay-results.json) and [replay script](../../../scripts/ghost/ghost-replay.cjs).

The historical analysis used native live-scoring candidate `130222d` in [PR #67](https://github.com/EmilioG2004/Ruski-Report/pull/67). The [prospective evaluation protocol v1](evaluation-v1.md) defines the separate rules for future games, including newcomers, checkpoint eligibility, baselines and the release criteria.

The [pregame comparison](pregame.md) recommends a neutral reference after a separate 21-game fit and 11-game playoff check. The [live benchmark](live-benchmark.md) recommends using cup lead alone for the private preview. The [committed live state reader](live-state.md) supplies the exact command timeline for these development tools.

## Recommendation

Give GHOST a private trial alongside the next live-scoring build. Start with a measurable question. **After the same number of shots, do player ratings improve our estimate of who wins beyond the cup lead alone?** In this replay the current ratings made a simple live model worse at both tested checkpoints.

For the first public feature, show a **Matchup** section with verified shooting percentages, attempt counts, and a replay of how the lead changed. Withhold public win percentages until prospective results support them. Keep predictions off the scorer screen and separate from all official results, seeding, bracket progression, and moderation. If probabilities qualify, show estimated chances that sum to 100%. Leave out the original pricing margin, odds adjustments, stakes and bet ledger.

## What I tested

I used the three workbooks referenced by the web app in `ruski_bets/public/data`, including its partial 2026 snapshot. The 2026 file at the download root is a different snapshot. The completed reference is Ruski Report’s `docs/2026 Ruski Stat Sheet.xlsx`. Each snapshot served a different purpose. Duplicate copies under `dist/data` added no games.

| Sample selection | Games |
| --- | ---: |
| Completed reference results | 59 |
| Without shot-by-shot scorecards | −3 |
| Already in the early 2026 snapshot | −22 |
| Additional matchup with the same players on both sides as an earlier meeting, excluded conservatively | −1 |
| Roster or profile could not be matched safely | −1 |
| **Evaluated games across 29 teams** | **32** |

The 22 earlier scorecards’ makes and misses reconciled to all 64 player rows in the early 2026 summary. The same 22 matchups, winner labels and leads after ten shots per side were present in the completed file. I kept the original GHOST forecasts frozen at that snapshot and used the completed file for evaluation. A production system must identify each rematch by match ID.

This is a retrospective check. Snapshot membership stands in for exact game time, some teams appear more than once, and the history uses the original alias rules. The model’s original design and parameter choices may already reflect knowledge of some games. The results justify an experiment. They do not establish a long-run win rate.

### Pregame forecasts

| Method | Correct picks | Brier score | Log loss |
| --- | ---: | ---: | ---: |
| Always 50% | No favorite | 0.250 | 0.693 |
| GHOST, unadjusted win probabilities | 14 of 32 | 0.274 | 0.747 |
| Higher average player shooting rate after shrinkage | 15 of 32 | — | — |

The average GHOST favorite received **64.2%** and won **43.8%** of the games. The sample is too small to conclude the model is inherently worse than chance or that reversing the picks would work. The simple shooting comparison produces a pick only.

The most useful diagnostic is lineup coverage. In the 22 games where both pairs resolved to standings records, GHOST picked 12 winners and scored 0.241 Brier. In the other 10, it picked two and scored 0.347. These groups were examined after seeing results, and a standings record can have zero games. Audit identity and coverage before considering a filter. Those groups are too small to justify a new selection rule.

### Live estimates

I fit a separate one-variable logistic regression at each checkpoint using only the early scorecards. Its input is the difference in cups scored at that point. I also tested a fixed rule giving the leader 60% and a blend adding the original GHOST pregame log odds at full weight. An even score gives 50% under the two lead-only methods.

| Model | 10 attempts each, 32 games | 20 attempts each, 31 games |
| --- | ---: | ---: |
| Always 50% | 0.250 / 0.693 | 0.250 / 0.693 |
| Fixed 60% for the leader | 0.214 / **0.620** | 0.232 / 0.657 |
| Learned cup lead alone | **0.202** / 0.641 | **0.217** / **0.616** |
| Learned cup lead plus full GHOST pregame rating | 0.238 / 0.704 | 0.240 / 0.699 |

Each cell gives **Brier score / log loss**. Lower is better. Brier score averages squared probability errors. Log loss penalizes highly confident mistakes especially heavily. At ten attempts each, the leader won 19 of 24 games with a leader. Eight were tied. At twenty, the leader won 16 of 24, with seven tied. The second checkpoint excludes one game. The samples overlap, so the rows of evidence cannot be added together.

**Retrospective selection caveat.** For checkpoint k, both sides had to record more than k attempts, neither could reach ten cups in its first k attempts, and the final cup totals had to differ. This excludes games where a side’s kth attempt was its last. That rule uses future information and may bias these numbers. In the private trial, determine eligibility from the state at issue time alone. Retain every issued forecast and track unscorable outcomes separately.

The learned model used 22 training games at ten attempts per side and 19 at twenty. It fitted a slope of 0.669 and 0.555 respectively, with no intercept and a unit L2 penalty. For illustration, at ten attempts each it estimates about 66% with a one-cup lead and 79% with two. These are experimental outputs. Extrapolating these slopes to every shot, Redemption or overtime would be unsupported.

The same-time comparison is the important one. The leader-only model has information unavailable before the game. Adding the unmodified pregame forecast hurt both live metrics, but a smaller learned weight or a better pregame model might help. The fixed rule’s lower early log loss warns against excessive confidence.

## What to keep and repair

| Component | Finding | Proposed change |
| --- | --- | --- |
| Player estimates | `src/model/playerRatings.ts` starts players at 24.8% with weight equivalent to 30 attempts. Playoff shots count 1.4 times. | Keep shrinkage for small samples. Compare against a historical league average calculated using only earlier matches. Validate recency and playoff weights separately. |
| Seasons | `src/model/seasonWeights.ts` hard-codes 2026, 2025 and 2023 at 1.0, 0.5 and 0.2. An unlisted new season gets 0.1. | Use relative age from the prediction cutoff. A new season should have the highest weight. Do not treat two tournaments in one year as one event. |
| Historical inputs | `src/data/parseWorkbook.ts` reads season summaries. The 2023 parser reconstructs attempts from made cups and a percentage. The 2025 workbook alone gets separate playoff stats. | Flag reconstructed values and unknown attempts. Use only completed, earlier matches for new ratings. Require verified identity links across seasons and use pooled estimates for unknown players. |
| Team estimates | `src/model/teamRatings.ts` calculates an 82/18 composite. The simulator uses the individual shrunk rates and a separate standings adjustment capped at ±8%. | Audit the actual inputs. Compare the current adjustment with no adjustment, then consider a separate pair effect only after meaningful shared history. |
| Match engine | `src/model/simulation.ts` runs 30,000 seeded trials, randomly chooses the opener, stops at the last cup, and uses a 25-round cap with a tie routine. It lacks a faithful Redemption and repeated six-cup overtime process. | Retain reproducible simulation for offline experiments. Use the scoring engine’s observed phase and reader-visible score. Explicitly model the unresolved future rules and uncertain turn order. |
| Special events | The prototype omits Di, records Tri as a make, skips the Guy attempt and can consume two shooting opportunities for Vom. | Count Di/Tri as one miss with two/three cup effects. Count Guy as one miss. Model possible off-hand effects separately. Treat Vom as a non-shot. Confirm any lost-turn assumption against actual records. |
| Confidence | The label combines shot volume, shooting-rate uncertainty and pair-record availability. It measures no historical prediction accuracy. | Show how many attempts and prior games inform an estimate. Measure calibration separately, including newcomers and substitute rosters. |

The reference has **4,156 attempts in 56 recorded games**. Each game contributes just one winner label. The legacy normalizer assigns a normal phase to shots and reconstructs turn order from mirrored scorecard rows. The two games with a score above ten illustrate why an accumulated score cannot recover every phase transition.

## Proposed delivery sequence

### 1. Prepare the offline evaluation

Keep GHOST disabled by default. Defer physical iPhone qualification until the private simulator preview passes. Other native scoring, storage and release checks can continue. The first deliverable is an **offline replay and private forecast report**. It can run on the operator Mac, needs no production schema change, and can evaluate test matches after they finish.

- Confirm the stable match ID, roster membership at Start and committed session version. Players without verified history start at the pooled shooting rate. A substitute brings only their own history. Two veterans on a new team keep individual records and start with no pair adjustment.
- Freeze each pregame estimate before that match’s first shot. Exclude the current game, future standings, later corrections and simultaneous unfinished games from the rating inputs.
- At Start, after ten attempts per side and after twenty, record the probability, model version, feature cutoff, coverage, live session ID and version, and source projection. Link the final match revision only when it exists. Keep retrospective replays distinct from forecasts actually made in real time.
- For Excel uploads containing an already completed game, report a replay only. Do not claim it was forecast in advance. Leave legacy imports and the existing full-workbook endpoint untouched.
- Keep the raw workbooks, names and scorer credentials out of the app bundle, Git, analytics output and logs.

**Done when** the same pinned inputs reproduce the result, swapping team order complements the probability, a duplicate command cannot double-count a shot, and future events cannot change a saved forecast.

### 2. Qualify a private preview with native scoring

See the [private pilot and aggregate report](private-pilot.md) and [simulator results and physical device script](simulator-preview.md) for the synthetic checks. These games do not count toward prospective evidence.

First run a synthetic game through the [private backend](https://github.com/EmilioG2004/Ruski-Report/issues/76) and [internal spectator preview in Simulator](https://github.com/EmilioG2004/Ruski-Report/issues/85). Then [qualify both on a physical iPhone](https://github.com/EmilioG2004/Ruski-Report/issues/65) with GHOST off and on. Keep those results separate from predictive evidence. The preview must be unavailable in Release builds and to public clients. Use an independent, framework-free TypeScript module such as `backend/src/ghost/`. Train offline and ship a versioned set of coefficients. A Pi can evaluate this small arithmetic model without a hosted model service. Measure the actual overhead before enabling it.

1. Read the exact committed projection and its matching live session version. Use the frozen roster, turn and phase plus effective events from `readEffectiveLiveScoringEvents`. Session version and tournament projection version are separate numbers. Never substitute the latest scoring state for an older projection.
2. Derive the current round’s remaining cups from events since regulation or the last overtime began. Persisted scores accumulate across rounds. Model Redemption using the eligible shooters remaining when known. At Guy2Guy, before the first team is selected, retain the opening estimate. A suggested shooter can be overridden. Suppress the live estimate when the required state is ambiguous.
3. Compute after commit, outside `PostgresLiveProjectionWriter.publishInTransaction`. Keep the official scorer response independent of predictor availability. Key a live result by tournament and match IDs, session ID and version, projection version, checkpoint, model version and rating cutoff. Discard stale jobs after Undo, handoff or correction. Keep any recalculation separate from the first issued forecast.
4. Only after prospective validation, offer an optional public forecast via a version-pinned companion to `GET /api/v2/matches/:matchId`. Include both public team IDs, complementary probabilities, model version, cutoff, projection version and availability. Apply the same visibility checks as match detail. If the pinned forecast is missing, show the score alone. Never attach another version’s estimate.
5. Under Match Detail → Overview, render a compact card with two percentages, the current or pregame label, and the amount of history available. A later `MatchDetailPanel` can hold the trend. Refresh through `MatchDetailController` and its existing versioned updates. On final, display the official winner and optionally the forecast history. Hide predictions for cancelled games, forfeits, byes, missing scores, unresolved rosters and unqualified historical games.

**Done when** two clients agree on the match and version after reconnect and Undo, delay or failure of GHOST never blocks scoring, and the feature can be disabled independently. Repeat the existing eight-match load test with GHOST off and on. Retain command p95 ≤250 ms, p99 ≤500 ms and spectator tap-to-visible p95 ≤2 seconds.

### 3. Compare candidates on earlier games and validate on an untouched tournament

Register one candidate per checkpoint before prospective collection. During development start with the lead rule and one-variable regression above. Add features one group at a time. Test remaining cups on each side, possession, first or second attempt, phase, and then the frozen pregame estimate. Use an interaction between lead and remaining cups. A two-cup lead near the end should be tested separately from the same lead early on.

A second approach predicts individual shot outcomes using pooled player rates, then estimates win probability from the current state using a rules-aware simulator or cached transition table. This can use the larger shot sample while respecting the smaller game sample. Train rare-event rates across players first. Compare this approach with the score-only model before paying for per-shot simulation.

- Split by whole match and time. Keep every shot, Undo and revision of a game in the same fold. Use a later, untouched tournament for the release decision. Average by match so overtime games cannot dominate.
- Apply [the frozen comparison rules](evaluation-v1.md#score-against-fixed-alternatives) at the same checkpoints. Compare pregame with 50/50 and a simple shooting baseline. Compare live estimates with 50/50 and both lead-only rules.
- Record Brier score, log loss, calibration by broad probability range, coverage, and uncertainty in paired differences across games and tournaments. Do not count every shot as another independent game. Inspect performance for new players, missing records, replacements and rare phases.
- Enable public percentages only for states with repeatable improvement, tolerable calibration and no material operational regression. Keep any unsupported states private. The current sample does not justify a neural network or a separate cloud inference deployment.

**Verification scope** includes framework-free tests, backend lint and focused Jest, disposable PostgreSQL and restoration rehearsal for any new persistence, controller and service coverage for a public API addition, and iOS DTO, mapper, repository and controller tests. Verify compact and large phones, accessibility text, multiple tournaments, scheduled/live/final transitions and every unavailable state. Add workbook fixture and idempotent reimport tests if an adapter changes.

## Expansion priorities

1. **Matchup and game flow.** Display shooting with sample sizes, lead changes, longest run, and largest deficit overcome. These remain useful even if no predictor beats the baseline. Use only reliable event ordering for run and comeback claims.
2. **Bracket paths.** Adapt the external prototype’s `scripts/playoffOdds.ts` to the actual published bracket. Show possible opponents and guaranteed advancement through byes immediately. Once head-to-head probabilities pass validation, propagate them through each unresolved round and fix completed results at their official outcomes. Check that title probabilities sum to 100%.
3. **Turning points.** With a validated live curve, identify the largest swing, comeback likelihood and the importance of a Redemption shot. Replay corrected events before ranking them. Avoid causal claims about individual players.
4. **GHOST report card.** Publish historical forecast performance with sample size, coverage and the baseline. Retain issued forecasts separately from recomputed history so the record stays auditable.

## Run the backtest checks

The [GHOST workflow](../../../.github/workflows/ghost.yml) uses synthetic fixtures. From the repository root with Node 22 and Python 3.12, run the offline checks without a workbook, external prototype, credentials, database or server.

```sh
node --test scripts/ghost/*.test.cjs
python3.12 -B -m unittest discover -s scripts/ghost -p 'test_*.py'
(cd backend && npm ci --ignore-scripts --no-audit --no-fund && npm run lint && npm run build && npm test -- src/ghost/)
node --test scripts/ghost/integration/*.test.cjs
```

- [Historical replay](../../../scripts/ghost/historical.cjs) preserves the original archive filters, including the later-shot requirement. Only the historical utility uses worksheet names and aliases. [Metrics](../../../scripts/ghost/metrics.cjs) supplies the shared loss calculations, calibration and regularized lead fit.
- [Prospective evaluation](../../../scripts/ghost/prospective.cjs) consumes a single match’s already-reduced states and issued forecasts in committed order. Pass checkpoint `0` for Start, `10` or `20` for equal team attempts. `opportunity` has no final result input. `audit` joins the frozen outcome afterward. `summarize` rejects repeated match keys and reports counts, coverage, outcome completeness and losses.
- Each issued bundle contains a complementary pair for the candidate and each comparator. Use the same stable team order throughout. Comparator order is neutral, fixed shooting or cup-lead rule, then the fitted lead model for live checkpoints. See the [synthetic timelines](../../../scripts/ghost/prospective.test.cjs). The caller supplies the frozen models and verifies the forecast inputs against the registered manifest.
- [Paired comparison](../../../scripts/ghost/paired.py) takes scored `audit` rows from one tournament, checkpoint and model. It compares each candidate forecast with the same game’s baselines over 10,000 resamples of whole matches. A positive Brier gain favors the candidate. Keep individual rows private. This calculation alone cannot approve a model.

For the backend, see [point-in-time history inputs](history.md). The native scorer remains responsible for shot events and phase transitions. An offline timeline cannot issue live predictions.

## Reproduce the analysis

The [replay script](../../../scripts/ghost/ghost-replay.cjs) requires Node 22+, a built Ruski Report checkout with backend development dependencies, and a trusted local copy of the reviewed `ruski_bets` snapshot. A checkout of this repository alone is insufficient. The external TypeScript sources and input workbooks are not distributed with this analysis. The script executes selected model code. Node’s `vm` is a loader here, not a security boundary.

From the repository root, use a clean checkout to install and build the backend if needed. The legacy parser and reference workbook are the same on `f9f3fb4` and `130222d`.

```sh
(cd backend && npm ci && npm run build)
node scripts/ghost/ghost-replay.cjs "$HOME/Downloads/ruski_bets" "$PWD" > /tmp/ghost-replay.json
cmp docs/project-management/ghost/replay-results.json /tmp/ghost-replay.json
```

The script checks every key and integer count against [the reviewed results](replay-results.json) before printing aggregate JSON. Other numbers must agree to an absolute tolerance of `1e-12`. A mismatch exits nonzero with only the failed stage and guidance. The optional `cmp` is a stricter byte comparison and prints nothing on success.

A local rerun on December 30, 2026 with Node 22 reproduced 59 final results, 56 scorecards, 22 early games, 32 pregame and ten-attempt evaluations, and 31 twenty-attempt evaluations. The complete output was byte-identical, including the pregame GHOST Brier score and log loss of 0.274018 and 0.746584 and the lead-only ten-attempt values of 0.202389 and 0.640587 (rounded here). The script verifies the reviewed source files and four workbook snapshots by SHA-256, including the partial 2026 workbook under `ruski_bets/public/data` and the completed one under `docs`. It fails on changed inputs. Keep those inputs local and review any changes before updating the pinned hashes.

The script uses the backend’s ExcelJS to read cached values, calls the prototype’s rating and simulation functions, and checks winners against the legacy normalizer. It prints only aggregate JSON. It does not load the prototype’s dependencies, start the web app, write to workbooks or query a database. This exercise covers forecast functions with an adapted workbook reader. Browser rendering and manual price adjustments are outside its scope.
