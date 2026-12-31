import Testing
@testable import Ruski_Report

@MainActor
struct PublicBracketPathsTests {
    @Test func followsPublishedEdgesAndEffectiveSeeds() throws {
        let detail = cup()
        let paths = try #require(PublicBracketPaths(detail))
        #expect(paths.teams.map(\.id) == ["a", "b", "c", "d", "e", "f"])
        #expect(paths.teams.first?.seed == 1)
        #expect(detail.seeds.first?.calculatedSeed == 2)
        let route = paths.path(for: "a")
        #expect(route.map(\.state) == [.bye, .waiting, .conditional])
        #expect(route.map(\.id) == ["q1", "s2", "final"])
        #expect(route.first?.opponents.isEmpty == true)
        #expect(route[1].opponents.map(\.id) == ["d", "e"])
        #expect(route[2].opponents.map(\.id) == ["b", "c", "f"])
        #expect(paths.path(for: "d").map(\.state) == [.scheduled, .conditional, .conditional])
        #expect(paths.path(for: "missing").isEmpty)
    }

    @Test func correctedWinnerReplacesTheOldPathWithoutRewritingThePriorVersion() throws {
        let before = try #require(PublicBracketPaths(cup(status: .final, winner: d)))
        let after = try #require(PublicBracketPaths(cup(status: .final, winner: e, version: 9)))
        #expect(before.projection.version == 8)
        #expect(after.projection.version == 9)
        #expect(after.path(for: "e").first?.corrected == true)
        #expect(before.path(for: "d").map(\.state) == [.won, .scheduled, .conditional])
        #expect(after.path(for: "d").map(\.state) == [.lost])
        #expect(after.path(for: "e").map(\.state) == [.won, .scheduled, .conditional])
        #expect(before.path(for: "a")[1].opponents.map(\.id) == ["d"])
        #expect(after.path(for: "a")[1].opponents.map(\.id) == ["e"])
        #expect(after.path(for: "b")[2].opponents.map(\.id) == ["a", "e"])
    }

    @Test func cancellationStopsAdvancementAndForfeitUsesOnlyThePublishedWinner() throws {
        let stopped = try #require(PublicBracketPaths(cup(status: .cancelled)))
        #expect(stopped.path(for: "d").map(\.state) == [.cancelled])
        #expect(stopped.path(for: "e").map(\.state) == [.cancelled])
        #expect(stopped.path(for: "a")[1].state == .waiting)
        #expect(stopped.path(for: "a")[1].hasUnknownOpponent)
        #expect(stopped.path(for: "a")[1].opponents.isEmpty)
        let awarded = try #require(PublicBracketPaths(cup(status: .forfeited, winner: e)))
        #expect(awarded.path(for: "e").first?.forfeit == true)
        #expect(awarded.path(for: "d").map(\.state) == [.lost])
        #expect(awarded.path(for: "a")[1].opponents.map(\.id) == ["e"])
        for (status, expected) in [(PublicMatchStatus.inProgress, PublicBracketPaths.Step.State.live),
                                  (.postponed, .postponed)] {
            let pending = try #require(PublicBracketPaths(cup(status: status)))
            #expect(pending.path(for: "d").first?.state == expected)
            #expect(pending.path(for: "a")[1].opponents.count == 2)
        }
    }

    @Test func refusesStaleMatchSummariesAndUnpublishedSourceAssignments() {
        #expect(PublicBracketPaths(cup(status: .final)) == nil)
        #expect(PublicBracketPaths(cup(status: .forfeited)) == nil)
        #expect(PublicBracketPaths(cup(matchVersion: 7)) == nil)
        #expect(PublicBracketPaths(cup(matchTournament: "different")) == nil)
        #expect(PublicBracketPaths(cup(assigned: d)) == nil)
        #expect(PublicBracketPaths(cup(status: .final, winner: e, assigned: d)) == nil)
        #expect(PublicBracketPaths(cup(source: "final")) == nil)
        #expect(PublicBracketPaths(cup(source: "q2")) == nil)
    }

    @Test func mapsRealPublicSlotKindsAndKeepsUnknownTeamsUnresolved() throws {
        let detail = try PublicTournamentMapper.detail(
            from: PublicTournamentDetailEnvelopeDTO(
                contractVersion: 2, projection: publicProjectionDTO(), tournament: publicTournamentDTO()
            ),
            expectedTournamentId: publicTournamentId, expectedVersion: publicProjectionVersion
        )
        let paths = try #require(PublicBracketPaths(detail))
        let steps = paths.path(for: "team-alpha")
        #expect(steps.map(\.state) == [.bye, .waiting])
        #expect(steps.last?.corrected == true)
        #expect(steps.last?.hasUnknownOpponent == true)
        #expect(steps.last?.opponents.isEmpty == true)
    }

    private let d = PublicTeamIdentity(id: "d", name: "Delta")
    private let e = PublicTeamIdentity(id: "e", name: "Echo")

    private func cup(
        status: PublicMatchStatus = .scheduled, winner: PublicTeamIdentity? = nil, version: Int64 = 8,
        assigned: PublicTeamIdentity? = nil, source: String = "q4",
        matchVersion: Int64? = nil, matchTournament: String = "cup"
    ) -> PublicTournamentDetail {
        let a = PublicTeamIdentity(id: "a", name: "Alpha")
        let b = PublicTeamIdentity(id: "b", name: "Bravo")
        let c = PublicTeamIdentity(id: "c", name: "Charlie")
        let f = PublicTeamIdentity(id: "f", name: "Foxtrot")
        let corrected = version > 8
        let matchID = corrected ? "replacement" : "original"

        func node(_ id: String, _ round: Int, _ position: Int, _ slots: [PublicBracketSlot],
                  advanced: PublicTeamIdentity? = nil) -> PublicBracketMatch {
            PublicBracketMatch(
                id: id, round: round, position: position,
                status: slots.contains(.bye) ? .bye : advanced == nil ? .pending : .completed,
                matchId: id == "q4" ? matchID : nil,
                replacedMatchId: id == "q4" && corrected ? "original" : nil,
                slots: slots, winner: advanced
            )
        }
        func from(_ id: String, _ team: PublicTeamIdentity? = nil) -> PublicBracketSlot {
            .matchWinner(sourceBracketMatchId: id, team: team, seed: nil)
        }
        let bracket = PublicBracket(id: "draw", name: "Championship", size: 8, rounds: [
            PublicBracketRound(id: "r1", name: "Quarterfinals", sequence: 1, matches: [
                node("q1", 1, 1, [.team(a, seed: 1), .bye], advanced: a),
                node("q2", 1, 2, [.team(b, seed: 2), .bye], advanced: b),
                node("q3", 1, 3, [.team(c, seed: 3), .team(f, seed: 6)]),
                node("q4", 1, 4, [.team(d, seed: 4), .team(e, seed: 5)], advanced: winner)
            ]),
            PublicBracketRound(id: "r2", name: "Semifinals", sequence: 2, matches: [
                node("s1", 2, 1, [from("q2", b), from("q3")]),
                node("s2", 2, 2, [from(source, assigned ?? winner), from("q1", a)])
            ]),
            PublicBracketRound(id: "r3", name: "Final", sequence: 3, matches: [
                node("final", 3, 1, [from("s2"), from("s1")])
            ])
        ])
        let match = PublicMatchSummary(
            id: matchID, tournamentId: matchTournament,
            projection: .init(tournamentId: matchTournament, version: matchVersion ?? version, activatedAt: "now"),
            stage: .playoffs, sequence: 4, podId: nil, bracketMatchId: "q4", instance: 1, revision: 1,
            status: status, scoreAvailability: status == .final ? .unrecorded : .notApplicable,
            correction: .init(isCorrection: corrected, reason: nil, previousRevision: nil,
                              replacesMatchId: corrected ? "original" : nil, replacedByMatchId: nil),
            timestamps: .init(scheduledAt: nil, startedAt: nil, endedAt: nil, updatedAt: "now"),
            participants: [d, e].enumerated().map { index, team in
                .init(side: index + 1, role: index == 0 ? .home : .away, team: team, players: [],
                      seed: index + 4, score: nil, result: nil)
            },
            winner: winner
        )
        return PublicTournamentDetail(
            id: "cup", gameType: "ruski", year: 2027, name: "Cup", lifecycle: .playoffs,
            projection: .init(tournamentId: "cup", version: version, activatedAt: "now"),
            format: .init(formatVersion: 1, teamCount: 6, podCount: 3, podSizes: [2, 2, 2],
                          playersPerTeam: 2, gamesPerPair: 1, qualifiersPerPod: 2, bracketSize: 8,
                          allowByes: true, standingsRules: [], copiedFromPresetId: nil),
            rosters: [], pods: [],
            seeds: [a, b, c, d, e, f].enumerated().map { i, team in
                .init(team: team, calculatedSeed: i < 2 ? 2 - i : i + 1, effectiveSeed: i + 1, overridden: i < 2)
            },
            statistics: [], matches: [match], bracket: bracket
        )
    }
}
