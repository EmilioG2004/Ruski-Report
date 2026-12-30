# GHOST prospective evaluation protocol v1

**Protocol ID `ghost-eval-v1` · Frozen December 30, 2026 · [Issue #69](https://github.com/EmilioG2004/Ruski-Report/issues/69)**

**Decision.** Can a frozen model improve on simple alternatives for the same games at the same instant? Make three separate decisions, one at Start and one each at 10 and 20 attempts per team. A pass qualifies a state for product and operational review. Public percentages stay off until those reviews pass. The [32-game replay](README.md) is exploratory. It contributes no prospective evidence.

## Register before collecting

Use the next complete, separately authorized native-scoring tournament designated **before its first Start**. Enroll every pod and playoff match in that tournament, including newcomers, substitute lineups and rematches. Keep a private manifest with these fields.

| Record | Freeze before the first Start |
| --- | --- |
| Scope | Tournament ID, format and rules version, scheduled window, registration timestamp in UTC, operator and reviewer |
| Reproducibility | This protocol ID and commit, code and feature versions, training cutoff, permitted history sources, pooled rate and attempt count, model artifact hashes and baseline definitions |
| Decisions | One candidate per checkpoint, or mark that checkpoint untested. Record both fitted lead slopes, development folds, feature defaults and any disabled features. |
| Audit | Authorized readers, capture location, match inventory source, outcome freeze rule and deletion owner |

Keep an immutable copy and digest of the manifest. An unregistered run is exploratory. Do not register a tournament already in progress. Exclude simulations, device rehearsals, historical imports and completed workbook uploads from the trial.

For development, use expanding chronological splits by first Start. Keep each tournament ID and match ID together as a key, including every shot, Undo and revision. Within each development fold, recompute the pooled rate, preprocessing, lead slopes and all learned defaults using only games finalized before that validation window. Use the full pre-registration pool only for the final prospective trial. Keep simultaneous matches out of one another’s history until finalized. Never use future standings or guess chronology from sheet order. Unknown chronology is replay-only.

Hold the registered tournament out of fitting, feature selection and threshold setting. Its earlier committed finals may update a player’s running history under the frozen rule below. Never refit coefficients or the pooled prior during the trial. Review operational failures as they happen. Keep outcome-linked evaluation reports sealed until the cutoff. Evaluate predictive performance once at the outcome freeze. A model change or another test after an inconclusive result requires a new registration on later untouched data.

## What can be known at Start

Use the committed Start roster with two distinct stable team IDs and two resolved players per side. A verified current entrant is eligible with **zero previous games**. Mark the checkpoint unavailable if the current lineup is incomplete or a team is ambiguous. Use stable IDs and verified links only. Never merge by name, class year or worksheet. Keep tournaments in the same year distinct.

For the simple rating, freeze μ as total verified makes divided by total verified attempts in the pre-registration development history. Count each canonical attempt once. Exclude reconstructed counts, unresolved duplicates and incomplete results. Use the prototype’s 0.248 only if this pool is empty and record that fallback. For player i apply the same attempt-quality filters to played finals committed strictly before this match’s Start, including earlier matches in this tournament. Use only identity links and revisions already committed at the cutoff. A subsequent correction cannot change these inputs.

```text
rate(i) = (prior makes(i) + 30 × μ) / (prior attempts(i) + 30)
team rate = mean of the two player rates
```

| Roster case | Treatment |
| --- | --- |
| Two new players | Both start at μ. Two entirely new teams tie on the shooting baseline. |
| New player and veteran | Combine μ with the veteran’s shrunk rate. |
| Returning players, first partnership | Keep both individual histories. Assign zero pair adjustment until verified joint history exists. |
| Prior identity uncertain | Use only verified history and flag the uncertain link separately from confirmed zero attempts. |
| Replacement | Freeze the player actually present at Start. Transfer no attempts or chemistry from the departing player. Keep previous match rosters intact. |

For example, with μ = 0.248 a player with four makes in ten attempts enters the next game at 0.286. Do not count shots in the current match toward this rating. Record prior games, attempts and linkage quality separately from win probability. Do not infer freshman status or use a class-specific penalty.

## One opportunity per match and checkpoint

Use the canonical server commit order, never a client clock. Orient team A by ascending stable team ID and predict A’s eventual official win. Use the exact committed projection and its corresponding effective live events. Require a valid frozen roster, `in_progress`, `partial` score availability and an unambiguous score.

| State | First eligible boundary | What to exclude |
| --- | --- | --- |
| Start | Committed `start`, Guy2Guy, zero recorded attempts and confirmed 0–0. Freeze inputs then and issue before opener selection. | Scheduled matches, an unknown score or an opener already selected. |
| 10 each | First effective shot bringing attempts to exactly 10–10 in normal regulation, round 0, both cup totals below 10. | Unequal attempts, ambiguous order, Redemption or overtime. |
| 20 each | Same rule at exactly 20–20, evaluated independently of 10 each. | Same exclusions. No need for a later shot. |

- Count a make or miss once. Guy, Di, Tri and splash-out decorate one miss. Use canonical cup effects. Vom, phase commands and opening Guy2Guy activity add no attempts. Never equate a suggested shooter with an observed turn.
- If one team passes k before both reach k, mark that checkpoint skipped. Do not interpolate, wait for another shot or backfill. A game ending before k is unreached. A valid k–k forecast counts even when one side never shoots again.
- A known bye, cancellation or forfeit has no opportunity. A postponed match waits for a real Start. Flag missing inputs and unsupported phases explicitly. An unavailable model feature or worker failure at an otherwise eligible boundary counts as a missed forecast.
- Issue one immutable bundle containing the candidate and all comparators **after** the trigger commits and **before** the next change to that match’s session, scoring state, roster or result. Check freshness atomically at issue time. An unrelated match advancing the tournament projection does not move this cutoff. Never delay a scoring write. If the window closes, record a miss.
- Lock the first boundary even when it is skipped or unavailable. Duplicate commands, retries, handoffs, Undo, a later crossing of the same checkpoint and corrections cannot replace it. Expire stale work and hide stale displays. Store recomputations as replay. A rematch under a different match ID is a new game.

Privately retain the tournament and match IDs, both team IDs in order, frozen roster reference, checkpoint, trigger command ID and sequence (never a full receipt or roster payload), session ID and version, projection version, source revision if present, feature cutoff and issue time, model and protocol versions, coverage flags, probabilities and disposition. A live session has no final revision ID. Attach the outcome and final revision separately.

## Resolve and reconcile

Freeze outcomes seven days after the tournament first enters `completed`, at the same UTC time. Use the latest audited result committed by that cutoff. A tournament that never completes cannot pass. Require a played final with complete score and exactly one official winner among the same two teams. Keep a result correction in the original match and fold. A post-Start lineup correction that changes who played, void, cancellation, forfeit, ambiguous winner, missing score or unresolved final makes the issued bundle unscorable. Never relabel after the cutoff. Record later corrections in a separate audit note.

For each checkpoint, reconcile all registered match IDs into mutually exclusive dispositions. Classify only from facts known at the boundary. Count prior exclusions first, then unreached or skipped boundaries, then unavailable state at the boundary, then eligible opportunities. Later changes never remove an eligible opportunity or convert a miss to an exclusion. Retain one reason per disposition. Reconcile eligible opportunities as follows.

```text
eligible = missed or invalid bundles + issued bundles
issued = unscorable + scored
coverage = issued / eligible
outcome completeness = scored / issued
```

Report denominators and reasons even when zero. An unknown denominator, zero denominator or broken reconciliation cannot pass. Independently reconcile the opportunity log against committed scoring receipts so a stopped worker cannot silently improve coverage.

### Boundary examples for implementation

| Committed sequence | Required result at 10 each |
| --- | --- |
| Attempts go from 10–9 to 10–10 at 6–5 cups. A valid bundle arrives before the next command, then one team never shoots again. | Count the issued bundle. No future-attempt filter. |
| Attempts go from 10–9 to 11–9 to 11–10. | Skipped even if an Undo later revisits 10–10. |
| A qualifying 10–10 trigger is followed by Undo before the worker responds. | Eligible, missed. Discard the stale output. |
| A timely issued bundle is followed by a forfeit. | Eligible, issued, unscorable. |
| A duplicate receipt is followed by a correction to the winning team before outcome freeze, with the same participants. | One original forecast scored against the corrected official winner. |

## Score against fixed alternatives

Use the same scored matches for every comparison at a checkpoint. Include 50/50 at all checkpoints. At Start also give 60% to the higher team rate and 40% to the other side, with exact ties at 50%. At each live checkpoint also compare with both rules below.

1. Give the cup leader 60%, the other side 40% and a tie 50%.
2. Use `p(A) = 1 / (1 + exp(−β × (cupsA − cupsB)))`. Fit one slope per checkpoint on eligible development games only, minimizing summed negative log likelihood plus `β² / 2`, without an intercept. Lock the slopes in the manifest. If a slope cannot be trained, that live state is untested.

For each scored match let y = 1 if A wins and 0 otherwise. Model outputs must be finite, within [0,1] and complementary to within 0.000001. Keep full precision. Count an invalid bundle as a miss in coverage and leave it out of the accuracy comparison. Each match weighs one within its checkpoint. Never pool checkpoints or treat individual shots as independent results.

| Measure | Definition |
| --- | --- |
| Primary | Mean Brier loss `(p − y)²`. Gain equals baseline loss minus candidate loss, paired by match. Positive favors the candidate. |
| Secondary | Mean log loss in nats `−y ln(p) − (1 − y) ln(1 − p)`. Clip p to [0.000001, 0.999999] only for this metric. |
| Calibration | Group favorite probabilities into [0.50, 0.60), [0.60, 0.75) and [0.75, 1]. Assign A on an exact tie. For each nonempty bin report count, mean confidence and actual favorite win fraction. Average the absolute gaps weighted by bin counts. |

### Decision rules

These are provisional engineering standards frozen for v1, chosen before prospective collection. They are not estimates from the historical replay. Apply the following tests separately at Start, 10 each and 20 each.

1. **Insufficient evidence.** Require intact registration, a complete audit trail, at least 40 scored matches involving at least 20 distinct teams, ≥90% coverage and ≥95% outcome completeness. If any condition fails, keep that state private.
2. **Accuracy.** Require mean Brier gain ≥0.010 against **every** listed baseline for the state. Candidate mean log loss may exceed each comparator by at most 0.010 nats.
3. **Uncertainty.** Sort by tournament and match ID. Use 10,000 paired bootstrap draws of the same number of whole matches, with replacement, sharing indices across comparators. In Python 3.12 initialize `rng = random.Random(69)` once per checkpoint and call `rng.randrange(n)` for each sampled index. For each draw take the smallest mean gain across comparators. Require the 167th smallest such gain to be positive (one-sided lower bound with a 5% budget split across three checkpoints). Also remove each team’s matches in turn and require positive mean gains against every comparator each time. Undefined sensitivity results are insufficient evidence.
4. **Calibration.** Require weighted absolute gap ≤0.10 and no bin with at least ten games and a gap above 0.15. Report sparse bins privately. They do not establish standalone accuracy.
5. **Disposition.** Passing every test permits review of that checkpoint only. Check evidence and uncertainty first. An inconclusive bound means insufficient evidence. With sufficient evidence, a failed performance or calibration test means defer. All other states, including per-shot playback, Redemption and overtime, stay private. Record the evidence and decision in [#77](https://github.com/EmilioG2004/Ruski-Report/issues/77). Operational, privacy and release checks remain separate.

Report the same diagnostics for zero-history players, uncertain links, new partnerships, replacements and returning pairs. Groups may overlap. Do not select a favorable subgroup after seeing results. Repeated teams make the bootstrap approximate. One tournament cannot establish generalization across seasons. Do not tune on a failed evaluation and reuse it for approval.

## Privacy and retention

- Restrict raw pilot access to the named tournament operator and evaluation reviewer. Store encrypted, access-controlled records with opaque IDs. Keep the manifest, operational counts and issue-time forecast records separate from the sealed evaluation report. Keep identity resolution in the authoritative system. No names, workbook rows, credentials or individual forecast records in Git, analytics, logs or public artifacts.
- Delete identifiable evaluation copies, linkage data and row-level forecast exports within 90 days of outcome freeze or trial cancellation. For an abandoned trial, cancel at 180 days after its registered end if still incomplete. Include temporary files and backup expiry. Record deletion. Keep only the non-identifying protocol, model versions, aggregate metrics and decision thereafter. This rule never deletes canonical tournament, scoring or audit data.
- Release only reviewed aggregates. Suppress groups below ten scored matches and complementary cells that would reveal them. Never expose a private forecast on a scorer screen, through a public endpoint or to standings, seeding, brackets, moderation or writer selection. Internal UI rehearsals use synthetic data only.
