import Foundation

extension PublicDisplayFixtures {
    /// Use one ordered series for the synthetic shot log, totals and scorecard.
    nonisolated static func displayMatch(_ summary: PublicMatchSummary) -> PublicMatchDetail {
        let live = summary.id == "public-live-partial"
        let rematch = summary.id == "public-playoff-rematch"
        let measured = live || rematch || summary.id == "public-final-complete"
        let attempts = live ? 5 : 10
        let scored = [[2, 3, 4, 6, 7, 8], rematch ? [0, 1, 5, 6, 7] : [0, 1, 5, 6]]
        var events: [PublicMatchEvent] = []
        var rows: [PublicScorecardRow] = []
        var lines: [PublicBoxScoreRow] = []
        var statistics: [PublicStatistic] = []
        if measured {
            for i in 0..<attempts {
                for (index, participant) in summary.participants.enumerated() {
                    let number = events.count + 1
                    let player = participant.players[i % 2]
                    let make = scored[index].contains(i)
                    let id = "\(summary.id)-shot-\(number)"
                    let values: [String: JSONValue] = [
                        "phase": .string("normal"), "turnNumber": .number(Double(number)),
                        "teamTurnOrder": .number(Double(participant.side)), "shotInTeamTurn": .number(1),
                        "outcome": .string(make ? "make" : "miss"), "cupDelta": .number(make ? 1 : 0)
                    ]
                    events.append(PublicMatchEvent(
                        id: id, sequence: number, type: "shot_attempt", teamId: participant.team.id,
                        playerId: player.id, occurredAt: nil, details: values
                    ))
                    rows.append(PublicScorecardRow(
                        id: id, sequence: number, side: participant.side, teamId: participant.team.id,
                        playerId: player.id, playerDisplayName: player.displayName, values: values
                    ))
                }
            }
            for (offset, participant) in summary.participants.enumerated() {
                let team = participant.team
                let makes = Double(scored[offset].filter { $0 < attempts }.count)
                let values = ["makes": makes, "attempts": Double(attempts),
                              "shooting_percentage": makes / Double(attempts)]
                statistics.append(PublicStatistic(
                    scope: .match, scopeId: summary.id, stage: summary.stage, subject: .team(team), values: values
                ))
                lines.append(PublicBoxScoreRow(
                    id: team.id, subjectId: team.id, subjectDisplayName: team.name, subjectType: .team,
                    teamId: team.id, values: values
                ))
            }
        }
        let history: [PublicMatchupHistory] = [
            .init(teamId: redTeam.id, games: live ? 0 : 1, makes: live ? 0 : 6, attempts: live ? 0 : 10),
            .init(teamId: blueTeam.id, games: live ? 2 : 1, makes: live ? 9 : (rematch ? 4 : 5),
                  attempts: live ? 20 : 10)
        ]
        return PublicMatchDetail(
            id: summary.id, summary: summary, events: events, statistics: statistics,
            boxScore: measured ? PublicBoxScore(columns: [
                .init(key: "makes", label: "Makes", format: .integer),
                .init(key: "attempts", label: "Attempts", format: .integer),
                .init(key: "shooting_percentage", label: "Shooting", format: .percentage)
            ], rows: lines, totals: [:]) : nil,
            scorecard: measured ? PublicScorecard(columns: [
                .init(key: "outcome", label: "Result", kind: .value),
                .init(key: "cupDelta", label: "Cups", kind: .value)
            ], rows: rows) : nil,
            matchupHistory: measured ? history : nil
        )
    }
}
