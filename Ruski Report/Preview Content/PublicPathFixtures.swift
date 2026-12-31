import Foundation

extension PublicDisplayFixtures {
    nonisolated static func publicPathBracket(red: PublicTeamIdentity, blue: PublicTeamIdentity) -> PublicBracket {
        PublicBracket(
            id: "bracket-long-content",
            name: "The Championship Bracket with Particularly Long Participant Names",
            size: 4,
            rounds: [
                PublicBracketRound(id: "round-long", name: "Semifinals", sequence: 1, matches: [
                    PublicBracketMatch(
                        id: "bracket-long", round: 1, position: 1, status: .inProgress,
                        matchId: "public-long-match", replacedMatchId: nil,
                        slots: [.team(red, seed: 1), .team(blue, seed: 4)], winner: nil
                    ),
                    PublicBracketMatch(
                        id: "bracket-long-other", round: 1, position: 2, status: .pending,
                        matchId: "public-long-other", replacedMatchId: nil,
                        slots: [.team(greenTeam, seed: 2), .team(goldTeam, seed: 3)], winner: nil
                    )
                ]),
                PublicBracketRound(id: "round-final", name: "Championship Final", sequence: 2, matches: [
                    PublicBracketMatch(
                        id: "bracket-long-final", round: 2, position: 1, status: .pending,
                        matchId: nil, replacedMatchId: nil,
                        slots: [
                            .matchWinner(sourceBracketMatchId: "bracket-long", team: nil, seed: nil),
                            .matchWinner(sourceBracketMatchId: "bracket-long-other", team: nil, seed: nil)
                        ], winner: nil
                    )
                ])
            ]
        )
    }
}
