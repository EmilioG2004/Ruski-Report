#if DEBUG && GHOST_PREVIEW
import Foundation

nonisolated struct GhostScoreDTO: Decodable, Equatable, Sendable {
    struct Team: Decodable, Equatable, Sendable, Identifiable {
        let id: String
        let name: String
        let score: Int?
    }

    enum Status: String, Decodable, Sendable {
        case scheduled, inProgress = "in_progress", final, cancelled, forfeited, bye
    }

    let schemaVersion: Int
    let synthetic: Bool
    let tournamentId: String
    let matchId: String
    let projectionVersion: Int
    let sessionId: String?
    let sessionVersion: Int
    let status: Status
    let scoreAvailability: String
    let teams: [Team]
    let winnerTeamId: String?

    var canShowScores: Bool {
        (status == .inProgress && scoreAvailability == "partial") ||
        (status == .final && scoreAvailability == "complete")
    }
}

nonisolated struct GhostForecastEnvelopeDTO: Decodable, Sendable {
    struct Forecast: Decodable, Sendable {
        let tournamentId: String
        let matchId: String
        let projectionVersion: Int
        let sessionId: String
        let sessionVersion: Int
        let checkpoint: Int
        let modelVersion: String
        let teamIds: [String]
        let probabilities: [Double]
        let historyAttempts: [Int]
        let issuedAt: String
    }

    let schemaVersion: Int
    let synthetic: Bool
    let forecast: Forecast?
}

nonisolated struct GhostPrediction: Equatable, Sendable {
    let checkpoint: Int
    let probabilities: [Double]
    let historyAttempts: [Int]

    // Round just one side so the displayed percentages always sum to 100.
    func percent(at index: Int) -> Int {
        let first = Int((probabilities[0] * 100).rounded())
        return index == 0 ? first : 100 - first
    }
}

nonisolated enum GhostPreviewMapper {
    static func score(_ score: GhostScoreDTO) throws -> GhostScoreDTO {
        guard score.schemaVersion == 1, score.synthetic,
              !score.matchId.isEmpty, !score.tournamentId.isEmpty,
              score.projectionVersion > 0, score.sessionVersion >= 0,
              score.teams.count == 2 || (score.status == .bye && score.teams.count == 1),
              Set(score.teams.map(\.id)).count == score.teams.count,
              score.teams.allSatisfy({
                  !$0.id.isEmpty && !$0.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                  ($0.score ?? 0) >= 0
              }),
              score.winnerTeamId == nil || score.teams.contains(where: { $0.id == score.winnerTeamId })
        else { throw URLError(.cannotParseResponse) }
        return score
    }

    // Forecast order is stable ID order. The score can use a different home/away order.
    static func prediction(
        _ envelope: GhostForecastEnvelopeDTO,
        for score: GhostScoreDTO
    ) -> GhostPrediction? {
        guard envelope.schemaVersion == 1, envelope.synthetic, let value = envelope.forecast,
              score.schemaVersion == 1, score.synthetic, score.status == .inProgress,
              score.canShowScores, score.teams.count == 2, score.winnerTeamId == nil,
              score.teams.allSatisfy({ $0.score != nil }),
              value.tournamentId == score.tournamentId, value.matchId == score.matchId,
              value.projectionVersion == score.projectionVersion,
              !value.sessionId.isEmpty, value.sessionId == score.sessionId,
              value.sessionVersion == score.sessionVersion, value.sessionVersion > 0,
              value.teamIds.count == 2, Set(value.teamIds).count == 2,
              value.probabilities.count == 2, value.probabilities.allSatisfy({ (0...1).contains($0) }),
              abs(value.probabilities.reduce(0, +) - 1) <= 0.000001,
              value.historyAttempts.count == 2, value.historyAttempts.allSatisfy({ $0 >= 0 }),
              let first = value.teamIds.firstIndex(of: score.teams[0].id),
              value.teamIds[1 - first] == score.teams[1].id,
              isTimestamp(value.issuedAt)
        else { return nil }

        switch (value.checkpoint, value.modelVersion) {
        case (0, "ghost-pregame-neutral-v1"):
            guard score.teams.allSatisfy({ $0.score == 0 }),
                  value.probabilities == [0.5, 0.5] else { return nil }
        case (10, "ghost-live-lead-v1"), (20, "ghost-live-lead-v1"):
            guard score.teams.allSatisfy({ (0..<10).contains($0.score ?? -1) }) else { return nil }
        default:
            return nil
        }
        let order = [first, 1 - first]
        return GhostPrediction(
            checkpoint: value.checkpoint,
            probabilities: order.map { value.probabilities[$0] },
            historyAttempts: order.map { value.historyAttempts[$0] }
        )
    }

    private static func isTimestamp(_ string: String) -> Bool {
        let formatter = ISO8601DateFormatter()
        if formatter.date(from: string) != nil { return true }
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.date(from: string) != nil
    }
}
#endif
