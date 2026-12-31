//
//  PublicMatchInsights.swift
//  Ruski Report
//

/// Rebuild from one published detail, including its frozen participants and
/// effective events. An Undo or correction replaces the entire calculation.
nonisolated struct PublicMatchInsights: Equatable {
    struct Shooting: Equatable {
        let makes: Int
        let attempts: Int

        static func read(_ values: [String: Double?]) -> Self? {
            guard let rawAttempts = values["attempts"] ?? nil,
                  let rawMakes = values["makes"] ?? nil,
                  let attempts = Int(exactly: rawAttempts),
                  let makes = Int(exactly: rawMakes),
                  makes >= 0, attempts >= makes else { return nil }
            if let misses = values["misses"] ?? nil, misses != Double(attempts - makes) { return nil }
            return Self(makes: makes, attempts: attempts)
        }
    }

    struct Flow: Equatable {
        let leadChanges: Int
        let longestRuns: [String: Int]
        let deficitOvercome: Int?
    }

    /// A missing entry is unknown. A recorded 0/0 has no shooting percentage.
    let shooting: [String: Shooting]
    let flow: Flow?

    init(detail: PublicMatchDetail) {
        let match = detail.summary
        let participants = match.participants
        guard detail.id == match.id, match.tournamentId == match.projection.tournamentId,
              participants.count == 2, participants[0].team.id != participants[1].team.id,
              (match.status == .inProgress && match.scoreAvailability == .partial) ||
              (match.status == .final && match.scoreAvailability == .complete) else {
            shooting = [:]
            flow = nil
            return
        }
        let totals = Dictionary(uniqueKeysWithValues: participants.map {
            ($0.team.id, Self.totals(for: $0.team.id, in: detail))
        }).compactMapValues { $0 }
        shooting = totals
        flow = Self.gameFlow(detail, totals: totals)
    }

    private static func totals(for id: String, in detail: PublicMatchDetail) -> Shooting? {
        let stats = detail.statistics.filter {
            guard $0.scope == .match, $0.scopeId == detail.id, $0.stage == detail.summary.stage,
                  case .team(let team) = $0.subject else { return false }
            return team.id == id
        }
        let rows = detail.boxScore?.rows.filter {
            $0.subjectType == .team && $0.subjectId == id && $0.teamId == id
        } ?? []
        // Never combine player lines or add two representations of one total.
        guard stats.count <= 1, rows.count <= 1 else { return nil }
        let fromStats = stats.first.flatMap { Shooting.read($0.values) }
        let fromBox = rows.first.flatMap { Shooting.read($0.values) }
        if !stats.isEmpty && !rows.isEmpty && fromStats != fromBox { return nil }
        return fromStats ?? fromBox
    }

    private struct Side {
        var attempts = 0
        var makes = 0
        var cups = 0
        var run = 0
        var longestRun = 0
        var largestDeficit = 0
    }

    private static func gameFlow(_ detail: PublicMatchDetail, totals: [String: Shooting]) -> Flow? {
        let teams = detail.summary.participants
        guard totals.count == 2 else { return nil }
        var sides = [Side(), Side()]
        var lastLeader: Int?
        var changes = 0
        var sequence = 0
        var ids = Set<String>()
        var turn = Turn()

        for event in detail.events {
            // Voids leave sequence gaps. Never infer order from timestamps or
            // restore a removed event to fill a gap.
            guard event.sequence > sequence, ids.insert(event.id).inserted else { return nil }
            sequence = event.sequence
            if event.type == "phase_transition" || event.type == "vom" { continue }
            guard event.type == "shot_attempt",
                  let side = teams.firstIndex(where: { $0.team.id == event.teamId }),
                  turn.advance(event.details, side: teams[side].side),
                  case .string(let outcome) = event.details["outcome"],
                  outcome == "make" || outcome == "miss",
                  case .number(let value) = event.details["cupDelta"],
                  let cups = Int(exactly: value), (0...3).contains(cups) else { return nil }
            sides[side].attempts += 1
            if outcome == "make" { sides[side].makes += 1 }

            // Use the published cup effect. A Di or Tri scores cups on a
            // missed attempt. A scoreless play never ends an unanswered run.
            guard cups > 0 else { continue }
            let opponent = 1 - side
            sides[side].cups += cups
            sides[side].run += cups
            sides[side].longestRun = max(sides[side].longestRun, sides[side].run)
            sides[opponent].run = 0
            let lead = sides[side].cups - sides[opponent].cups
            guard lead > 0 else { continue }
            sides[opponent].largestDeficit = max(sides[opponent].largestDeficit, lead)
            // The first lead and returns to a tie are not changes of leader.
            if let lastLeader, lastLeader != side { changes += 1 }
            lastLeader = side
        }

        guard sides.contains(where: { $0.attempts > 0 }) else { return nil }
        for i in teams.indices {
            let expected = Shooting(makes: sides[i].makes, attempts: sides[i].attempts)
            guard totals[teams[i].team.id] == expected, teams[i].score == sides[i].cups else { return nil }
        }
        var deficit: Int?
        if detail.summary.status == .final {
            guard let winner = teams.firstIndex(where: { $0.team.id == detail.summary.winner?.id }),
                  sides[winner].cups > sides[1 - winner].cups else { return nil }
            deficit = sides[winner].largestDeficit
        }
        return Flow(
            leadChanges: changes,
            longestRuns: [teams[0].team.id: sides[0].longestRun, teams[1].team.id: sides[1].longestRun],
            deficitOvercome: deficit
        )
    }

    /// Older scorecards may mirror the two sides without an observed phase
    /// or order. Their shooting totals can still stand alone.
    private struct Turn {
        var number = 0
        var shot = 0
        var side = 0
        var phase = ""

        mutating func advance(_ details: [String: JSONValue], side: Int) -> Bool {
            guard case .string(let phase) = details["phase"],
                  ["normal", "redemption", "overtime"].contains(phase),
                  case .number(let rawTurn) = details["turnNumber"],
                  let next = Int(exactly: rawTurn), next > 0, next >= number,
                  details["teamTurnOrder"] == .number(Double(side)) else { return false }
            if next == number {
                guard self.side == side, self.phase == phase else { return false }
                shot += 1
            } else {
                shot = 1
            }
            number = next
            self.side = side
            self.phase = phase
            return details["shotInTeamTurn"] == .number(Double(shot))
        }
    }
}
