# GHOST simulator evidence and device script

[Issue #85](https://github.com/EmilioG2004/Ruski-Report/issues/85) checks whether the [private pilot](private-pilot.md) can follow a synthetic match without affecting scoring. Both Debug roles ran in Xcode 26.5 on the iOS 26.5 Simulator. This is a functional check. It contributes **zero** qualifying games to #77.

## Recorded results

Each row includes three fresh matches. The scorer and spectator swapped devices for the second row. All six completed with 50 distinct accepted commands, four deliberate retries, one Undo and 44 effective shots **per match**. Both apps were terminated and relaunched mid-game. Replaying the last accepted command restored the scorer at the same version. All six final scores were 10–6. A separately audited correction changed the winner and published 6–10.

| Spectator | Scorer | Enabled | Disabled | Slow and failed |
| --- | --- | --- | --- | --- |
| iPhone SE (3rd generation) | iPhone 17 Pro Max | 3 of 3 displayed | Score only | Start only |
| iPhone 17 Pro Max | iPhone SE (3rd generation) | 3 of 3 displayed | Score only | Start only |

| Event | Session | Projection | Score A–B | Private preview with GHOST enabled |
| --- | ---: | ---: | --- | --- |
| Scheduled | 0 | 1 | No score | Hidden |
| Start | 1 | 2 | 0–0 | 50% / 50% |
| 10 attempts each | 22 | 23 | 6–5 | 66% / 34% |
| Undo, then replacement shot | 23, 24 | 24, 25 | 6–5 | Hidden at both versions |
| 20 attempts each | 44 | 45 | 8–6 | 75% / 25% |
| Final | 50 | 51 | 10–6 | Winner A only |
| Operator correction | Closed | 52 | 6–10 | Winner B only |

Each shown pair sums to 100%. Team A has zero prior attempts and team B has 24. The disabled run issues no forecast jobs. In the fault run, the first live worker returns after Undo and the second throws. Neither result appears. A separate HTTP 503 also removes the card while the score stays visible. The M7 writer commits during a held prediction. A stopped Mac can outlive the writer lease. Runs interrupted by sleep or unrecovered app restarts were discarded and repeated from fresh matches, without weakening fencing.

### Same 8–6 score at projection 45

| Private spectator | Separate scorer | Spectator when the forecast fails |
| --- | --- | --- |
| ![Spectator sees 75% and 25% with history counts](simulator/spectator.png) | ![Scorer sees only the official score](simulator/scorer.png) | ![Spectator still sees 8–6 without a forecast](simulator/fallback.png) |

Images show only synthetic teams. The first two captures are from the same game. The last is from the fault run.

## How the check works

The [driver](../../../scripts/ghost/rehearsal/simulator.cjs) scripts native actions through the Swift scoring repository, receipt mapper and read-only scorecard. It checks the command, version, publication and participant scores acknowledged by Swift. The [loopback adapter](../../../scripts/ghost/rehearsal/bridge.cjs) submits to the real M7 repository on a disposable backend. The separate Swift spectator polls score and forecast independently. An opt-in test observer checks the view's displayed state against both team IDs, scores, status, winner, versions, probabilities and prior counts. This tests application code with scripted inputs. It does not exercise finger taps, production sign-in, physical networking or load.

- A fresh, random capability for each role goes only to its app sandbox. The adapter listens on 127.0.0.1, accepts exact paths and refuses anonymous, cross-role, browser-origin and public requests. Scorer receipts and public tournament and match reads were checked for forecast fields. The adapter is absent from the public API.
- Debug flags `SCORING_REHEARSAL` and `GHOST_PREVIEW` are mutually exclusive. The normal Release simulator binary had neither entry point nor either configuration filename. The scorer binary had no spectator symbols or model identifier.
- Scheduled, live, final, corrected, interrupted and disabled states use the match flow. Additional display fixtures cover cancellation, forfeit, bye, unavailable final scores, dark mode with larger accessibility text and long names, and a tournament switch with the old forecast still on the wire. These fixtures alter only the spectator feed. The layout scrolls, wraps names and groups labels and values for accessibility. Manual VoiceOver and touch checks remain in the device session.

## Repeat on a Mac

Use Node 22, a working Xcode install with the two simulator types, and the matching iOS runtime. Keep the Mac awake for the run. The script creates and deletes its own simulators. It neither contacts a physical device nor needs a production service. Set `GHOST_SIM_RUNTIME` to change the runtime and `GHOST_EVIDENCE_DIR` to a new private directory to retain screenshots. The default removes screenshots on exit.

```bash
(cd backend && npm ci --ignore-scripts --no-audit --no-fund)
bash scripts/ghost/rehearsal/check-simulators.sh
```

## Physical iPhone script for #65

**Pending a separate device session.** Use the same candidate for both passes. Record commit, device and OS, network, backend version and the agreed #55 latency limits. Use an isolated disposable M7 environment with synthetic teams and a separately authorized internal spectator. The Simulator bridge is loopback-only. An iPhone's 127.0.0.1 points to that phone. Before starting, verify the physical scorer can reach the isolated M7 service and the private spectator is bound to its exact synthetic session. Keep the spectator adapter on its host. Never expose this scripted command bridge on a network or put a spectator credential on the scorer.

1. **Off.** Use the regular native scoring controls and a test scorekeeper account. Claim one fresh fixture. Confirm the spectator shows scheduled without a score. Start, select team A as opener, then alternate attempts between teams and players. Make A's first six and B's first five. Miss the remaining attempts through ten each. Check 6–5. Confirm no forecast throughout this pass.
2. **Reconnect.** Undo B's tenth miss and enter it again. Interrupt connectivity, restore it and reconcile the last receipt. Retry that command with its original ID. Verify a single accepted shot, one writer and the same score on both clients.
3. **Finish.** Continue alternating through 20 each. Make only A's 13th and 17th and B's 15th. Check 8–6. Give A two makes, enter Redemption for B, record two misses and finalize. Confirm 10–6 and winner A. Make the separate synthetic operator correction to 6–10. Verify winner B, a newer projection and intact scoring history.
4. **On.** Start a fresh copy with the private pilot enabled. Repeat steps 1–3. Pause at Start, 10 and 20 to verify the table and prior counts only on the separate spectator. Check the percentages disappear at the next version and stay absent at the second crossing. Verify the scorekeeper never receives predictions. Check large text, VoiceOver order, labels, scrolling and tap targets on device.
5. **Fallback.** Repeat with a worker held through Undo and unavailable at 20. Disconnect only the forecast feed. Confirm that the score, final, standings, seeds and bracket agree with the disabled run and that stale results never reappear. Verify separate evidence for accepted commands, effective attempts, duplicate handling, missed jobs and the revision change.
6. **Record and clean up.** Measure command submission to acknowledgement separately from commit to spectator score and commit to preview. Record sample counts, failures and p50/p95/p99 separately by mode. Exclude scripted pauses and label small samples. Stop on mixed versions, an unexpected writer, a lost or duplicate shot, a leaked forecast or an incorrect winner. Remove disposable access and retain only sanitized evidence. Complete the remaining storage, security, load and release gates in [#65](https://github.com/EmilioG2004/Ruski-Report/issues/65) before any rollout.
