//
//  PublicMatchInsightsTests.swift
//  Ruski ReportTests
//

import Testing
@testable import Ruski_Report

@MainActor
struct PublicMatchInsightsTests {
    typealias Shooting = PublicMatchInsights.Shooting

    @Test func separatesNoAttemptsUnknownAndMeasuredZero() {
        let start = insights([row("a", 0, 0), row("b", 0, 0)], [])
        #expect(start.shooting["a"] == Shooting(makes: 0, attempts: 0))
        #expect(start.flow == nil)
        let missed = insights([row("a", 0, 1), row("b", 0, 0)], [shot(3, "a", cups: 0)])
        #expect(missed.shooting["a"] == Shooting(makes: 0, attempts: 1))
        #expect(missed.flow?.leadChanges == 0)
        #expect(missed.flow?.longestRuns == ["a": 0, "b": 0])
        for unreliable in [row("a", 0, nil), row("a", nil, 0), row("a", 2, 1),
                           row("a", -1, 1), row("a", 0, 0.25), row("a", 0, .infinity)] {
            let unknown = insights([unreliable, row("b", 1, 2)], [])
            #expect(unknown.shooting["a"] == nil)
            #expect(unknown.shooting["b"] == Shooting(makes: 1, attempts: 2))
        }
        #expect(insights([], []).shooting.isEmpty)
    }

    @Test func readsEachTeamOnceWithoutPlayerOrRematchLeakage() {
        let a = PublicTeamIdentity(id: "a", name: "A")
        let counts: [String: Double?] = ["makes": 2, "attempts": 3]
        let stats = [
            PublicStatistic(scope: .match, scopeId: "other-match", stage: .podPlay, subject: .team(a), values: counts),
            PublicStatistic(scope: .match, scopeId: "match", stage: .podPlay, subject: .team(a), values: counts),
            PublicStatistic(scope: .match, scopeId: "match", stage: .podPlay,
                            subject: .player(id: "b", displayName: "Player"), values: counts)
        ]
        let once = ["a": Shooting(makes: 2, attempts: 3)]
        #expect(insights([], [], stats: stats).shooting == once)
        #expect(insights([row("a", 2, 3)], [], stats: stats).shooting == once)
        #expect(insights([row("a", 1, 3)], [], stats: stats).shooting.isEmpty)
        #expect(insights([row("a", 2, 3), row("a", 2, 3)], []).shooting.isEmpty)
    }

    @Test func tiesDoNotChangeLeaderAndRunsUseUnansweredCups() {
        let rows = [row("a", 3, 4), row("b", 2, 3)]
        let plays = [
            marker(1, "phase_transition"), marker(2, "phase_transition"),
            shot(3, "a"), shot(4, "b"), shot(5, "b", turn: 4, position: 2),
            shot(6, "a", cups: 0), shot(7, "a", turn: 6, position: 2),
            marker(8, "vom"), shot(9, "b", cups: 0), shot(10, "a")
        ]
        let live = insights(rows, plays, scores: [3, 2])
        #expect(live.flow?.leadChanges == 2)
        #expect(live.flow?.longestRuns == ["a": 2, "b": 2])
        #expect(live.flow?.deficitOvercome == nil)
        let final = insights(rows, plays, scores: [3, 2], state: (.final, .complete), winner: "a")
        #expect(final.flow?.deficitOvercome == 1)
        #expect(final.flow?.leadChanges == live.flow?.leadChanges)
    }

    @Test func multiCupMissesCountOnceAndVerifiedPhasesRemainOrdered() {
        let rows = [row("a", 1, 2), row("b", 0, 1)]
        let plays = [
            shot(1, "b", cups: 3), marker(2, "phase_transition"),
            shot(3, "a", cups: 2, phase: "redemption"), marker(4, "phase_transition"),
            shot(5, "a", phase: "overtime")
        ]
        let result = insights(rows, plays, scores: [3, 3])
        #expect(result.shooting["b"] == Shooting(makes: 0, attempts: 1))
        #expect(result.flow?.longestRuns == ["a": 3, "b": 3])
        #expect(result.flow?.leadChanges == 0)
    }

    @Test func voidGapsAndCorrectionsReplaceRatherThanAccumulate() {
        let original = insights([row("a", 1, 1), row("b", 0, 0)], [shot(3, "a")], scores: [1, 0])
        #expect(original.flow?.longestRuns["a"] == 1)
        let undone = insights([row("a", 0, 0), row("b", 0, 1)],
                              [marker(1, "phase_transition"), shot(5, "b", cups: 0)], version: 2)
        #expect(undone.flow?.longestRuns["a"] == 0)
        let corrected = insights([row("a", 0, 0), row("b", 1, 1)], [shot(5, "b")],
                                 scores: [0, 1], state: (.final, .complete), winner: "b", version: 3)
        #expect(corrected.flow?.longestRuns == ["a": 0, "b": 1])
        #expect(corrected.flow?.deficitOvercome == 0)
    }

    @Test func withholdsUnreliableFlowWithoutLosingShooting() {
        let rows = [row("a", 1, 1), row("b", 1, 1)]
        let badOrders = [
            [shot(1, "a"), shot(1, "b")], [shot(2, "a"), shot(1, "b")],
            [shot(1, "a"), shot(2, "b", turn: 1)], [shot(1, "a"), shot(2, "b", position: 2)],
            [shot(1, "a"), shot(2, "b", phase: "unknown")],
            [shot(1, "a"), shot(2, "b", phase: nil)],
            [shot(1, "a"), marker(2, "unrecognized"), shot(3, "b")],
            [shot(1, "a")], [shot(1, "a"), shot(2, "b", cups: 0)]
        ]
        for plays in badOrders {
            let result = insights(rows, plays, scores: [1, 1])
            #expect(result.flow == nil)
            #expect(result.shooting.count == 2)
        }
        let valid = [shot(1, "a"), shot(2, "b")]
        #expect(insights(rows, valid, scores: [2, 1]).flow == nil)
        #expect(insights(rows, valid, scores: [nil, 1]).flow == nil)
        #expect(insights(rows, valid, scores: [1, 1], state: (.final, .complete), winner: "a").flow == nil)
    }

    @Test func neverPresentsUnsupportedStatesAsMeasuredZeros() {
        let states: [(PublicMatchStatus, PublicScoreAvailability)] = [
            (.scheduled, .notStarted), (.postponed, .partial), (.forfeited, .notApplicable),
            (.cancelled, .notApplicable), (.final, .unrecorded)
        ]
        for state in states {
            let result = insights([row("a", 1, 1), row("b", 0, 0)], [shot(1, "a")], scores: [1, 0], state: state)
            #expect(result.shooting.isEmpty)
            #expect(result.flow == nil)
        }
    }

    private func insights(
        _ rows: [PublicBoxScoreRow], _ events: [PublicMatchEvent], scores: [Int?] = [0, 0],
        state: (PublicMatchStatus, PublicScoreAvailability) = (.inProgress, .partial),
        winner: String? = nil, version: Int64 = 1, stats: [PublicStatistic] = []
    ) -> PublicMatchInsights {
        let participants = ["a", "b"].enumerated().map { index, id in
            PublicMatchParticipant(
                side: index + 1, role: index == 0 ? .home : .away,
                team: PublicTeamIdentity(id: id, name: id.uppercased()), players: [],
                seed: nil, score: scores[index], result: nil
            )
        }
        let summary = PublicMatchSummary(
            id: "match", tournamentId: "cup",
            projection: PublicProjectionReference(tournamentId: "cup", version: version, activatedAt: "2027-06-02T00:00:00Z"),
            stage: .podPlay, sequence: 1, podId: "pod", bracketMatchId: nil, instance: 1, revision: nil,
            status: state.0, scoreAvailability: state.1,
            correction: PublicMatchCorrection(isCorrection: version == 3, reason: nil, previousRevision: nil,
                                              replacesMatchId: nil, replacedByMatchId: nil),
            timestamps: PublicMatchTimestamps(scheduledAt: nil, startedAt: nil, endedAt: nil, updatedAt: "2027-06-02T00:00:00Z"),
            participants: participants, winner: participants.first(where: { $0.team.id == winner })?.team
        )
        return PublicMatchInsights(detail: PublicMatchDetail(
            id: summary.id, summary: summary, events: events, statistics: stats,
            boxScore: PublicBoxScore(columns: [], rows: rows, totals: [:]), scorecard: nil
        ))
    }

    private func row(_ id: String, _ makes: Double?, _ attempts: Double?) -> PublicBoxScoreRow {
        PublicBoxScoreRow(id: id, subjectId: id, subjectDisplayName: id.uppercased(), subjectType: .team,
                          teamId: id, values: ["makes": makes, "attempts": attempts])
    }

    private func marker(_ sequence: Int, _ type: String) -> PublicMatchEvent {
        PublicMatchEvent(id: "event-\(sequence)", sequence: sequence, type: type,
                         teamId: nil, playerId: nil, occurredAt: nil, details: [:])
    }

    private func shot(_ sequence: Int, _ id: String, cups: Int = 1, turn: Int? = nil,
                      position: Int = 1, phase: String? = "normal") -> PublicMatchEvent {
        var details: [String: JSONValue] = [
            "turnNumber": .number(Double(turn ?? sequence)), "teamTurnOrder": .number(id == "a" ? 1 : 2),
            "shotInTeamTurn": .number(Double(position)), "outcome": .string(cups == 1 ? "make" : "miss"),
            "cupDelta": .number(Double(cups))
        ]
        if let phase { details["phase"] = .string(phase) }
        if cups > 1 { details["classification"] = .string(cups == 2 ? "di" : "tri") }
        return PublicMatchEvent(id: "event-\(sequence)", sequence: sequence, type: "shot_attempt",
                                teamId: id, playerId: "\(id)-1", occurredAt: nil, details: details)
    }
}
