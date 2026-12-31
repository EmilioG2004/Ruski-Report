//
//  PublicBracketPaths.swift
//  Ruski Report
//

/// A read-only index over one published bracket. A team can reach a later
/// round only by following an actual match_winner edge in that projection.
nonisolated struct PublicBracketPaths {
    struct Team: Identifiable, Equatable {
        let id: String
        let name: String
        let seed: Int?

        var label: String { seed.map { "#\($0) \(name)" } ?? name }

        static func ordered(_ lhs: Self, _ rhs: Self) -> Bool {
            (lhs.seed ?? .max, lhs.id) < (rhs.seed ?? .max, rhs.id)
        }
    }

    struct Step: Identifiable, Equatable {
        enum State: Equatable {
            case bye, won, lost, scheduled, live, postponed, cancelled, waiting, conditional
        }

        let id: String
        let round: String
        let position: Int
        let state: State
        let opponents: [Team]
        let hasUnknownOpponent: Bool
        let corrected: Bool
        let forfeit: Bool
    }

    let projection: PublicProjectionReference
    let teams: [Team]
    private let steps: [String: [Step]]

    func path(for teamID: String) -> [Step] {
        steps[teamID] ?? []
    }

    /// A pending game can supply several possible entrants. A cancellation
    /// supplies nobody, which is distinct from automatic advancement.
    private struct Branch {
        var teams: [Team] = []
        var unknown = false
        var qualified = false
    }

    init?(_ detail: PublicTournamentDetail) {
        guard detail.id == detail.projection.tournamentId,
              let bracket = detail.bracket else { return nil }

        let seeds = Dictionary(grouping: detail.seeds, by: \.id)
        let summaries = Dictionary(grouping: detail.matches, by: \.id)
        var entrants = [String: Team]()
        var paths = [String: [Step]]()
        var outputs = [String: Branch]()
        var previous = Set<String>()

        // Resolve each source once in round order. Incoherent or disconnected
        // brackets retain their official display without a speculative path.
        for round in bracket.rounds.sorted(by: { $0.sequence < $1.sequence }) {
            var current = Set<String>()
            for match in round.matches {
                guard match.round == round.sequence, match.slots.count == 2,
                      outputs[match.id] == nil else { return nil }
                current.insert(match.id)

                var sides = [Branch]()
                for slot in match.slots {
                    switch slot {
                    case .team(let team, let slotSeed):
                        let seed = seeds[team.id]?.first?.effectiveSeed ?? slotSeed
                        guard entrants[team.id] == nil, slotSeed == nil || seed == slotSeed else { return nil }
                        let entry = Team(id: team.id, name: team.name, seed: seed)
                        entrants[team.id] = entry
                        sides.append(Branch(teams: [entry], qualified: true))
                    case .matchWinner(let sourceID, let assigned, _):
                        guard previous.remove(sourceID) != nil, let source = outputs[sourceID] else { return nil }
                        if let assigned {
                            guard source.qualified, assigned.id == source.teams.first?.id else { return nil }
                        }
                        sides.append(source)
                    case .tbd: sides.append(Branch(unknown: true))
                    case .bye: sides.append(Branch())
                    }
                }

                let teams = sides.flatMap(\.teams)
                var summary: PublicMatchSummary?
                if let id = match.matchId {
                    guard let linked = summaries[id]?.first,
                          linked.projection == detail.projection, linked.tournamentId == detail.id,
                          linked.stage == .playoffs, linked.bracketMatchId == match.id,
                          linked.correction.replacedByMatchId == nil,
                          linked.winner?.id == match.winner?.id,
                          (linked.status == .final || linked.status == .forfeited) == (match.winner != nil),
                          Set(linked.participants.map(\.team.id)) == Set(teams.map(\.id))
                    else { return nil }
                    summary = linked
                }

                let bye = match.slots.contains(.bye)
                guard bye == (match.status == .bye),
                      !bye || (teams.count == 1 && match.winner != nil && match.matchId == nil)
                else { return nil }

                if summary?.status == .cancelled {
                    guard match.winner == nil else { return nil }
                    outputs[match.id] = Branch(unknown: true)
                } else if let winner = match.winner {
                    guard let entry = teams.first(where: { $0.id == winner.id }),
                          bye || sides.allSatisfy(\.qualified) else { return nil }
                    outputs[match.id] = Branch(teams: [entry], qualified: true)
                } else {
                    guard match.status != .completed else { return nil }
                    outputs[match.id] = Branch(teams: teams, unknown: sides.contains(where: \.unknown))
                }

                for (index, side) in sides.enumerated() {
                    let other = sides[1 - index]
                    for team in side.teams {
                        let state: Step.State
                        if bye { state = .bye }
                        else if summary?.status == .cancelled { state = .cancelled }
                        else if let winner = match.winner { state = team.id == winner.id ? .won : .lost }
                        else if !side.qualified { state = .conditional }
                        else if !other.qualified { state = .waiting }
                        else if summary?.status == .postponed { state = .postponed }
                        else if summary?.status == .inProgress || match.status == .inProgress { state = .live }
                        else { state = .scheduled }

                        paths[team.id, default: []].append(Step(
                            id: match.id, round: round.name, position: match.position, state: state,
                            opponents: other.teams.sorted(by: Team.ordered),
                            hasUnknownOpponent: other.unknown,
                            corrected: match.status == .corrected || match.replacedMatchId != nil ||
                                summary?.correction.isCorrection == true,
                            forfeit: summary?.status == .forfeited
                        ))
                    }
                }
            }
            guard previous.isEmpty else { return nil }
            previous = current
        }
        guard !entrants.isEmpty, previous.count == 1 else { return nil }
        projection = detail.projection
        teams = entrants.values.sorted(by: Team.ordered)
        steps = paths
    }
}
