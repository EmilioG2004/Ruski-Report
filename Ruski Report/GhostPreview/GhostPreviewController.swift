#if DEBUG && GHOST_PREVIEW
import Combine
import Foundation

@MainActor
final class GhostPreviewController: ObservableObject {
    @Published private(set) var score: GhostScoreDTO?
    @Published private(set) var prediction: GhostPrediction?
    @Published private(set) var disconnected = false

    private let repository: (any GhostPreviewLoading)?

    init(repository: (any GhostPreviewLoading)? = try? GhostPreviewRepository.configured()) {
        self.repository = repository
    }

    func observe() async {
        guard repository != nil else {
            disconnected = true
            return
        }
        // A slow or failed forecast must never stall the official scoreboard.
        async let scores: Void = poll { await self.refreshScore() }
        async let forecasts: Void = poll { await self.refreshForecast() }
        _ = await (scores, forecasts)
    }

    private func poll(_ refresh: () async -> Void) async {
        while !Task.isCancelled {
            await refresh()
            try? await Task.sleep(for: .milliseconds(350))
        }
    }

    func refreshScore() async {
        do {
            guard let repository else { return }
            let current = try GhostPreviewMapper.score(await repository.score())
            guard !Task.isCancelled else { return }
            if let score, current.tournamentId == score.tournamentId, current.matchId == score.matchId,
               current.projectionVersion < score.projectionVersion {
                disconnect()
                return
            }
            if score != current {
                prediction = nil
                score = current
            }
            if disconnected { disconnected = false }
        } catch {
            if !Task.isCancelled { disconnect() }
        }
    }

    func refreshForecast() async {
        guard let repository, let current = score, !disconnected,
              current.status == .inProgress, current.canShowScores else { return }
        let envelope = try? await repository.forecast()
        guard !Task.isCancelled, !disconnected, score == current else { return }
        let next = envelope.flatMap { GhostPreviewMapper.prediction($0, for: current) }
        if next != prediction { prediction = next }
    }

    func disconnect() {
        prediction = nil
        disconnected = true
    }
}

// Opt-in UI qualification signal. No names, raw responses, commands, credentials
// or individual player records are written. Only the latest screen is retained.
struct GhostDisplayedState: Encodable, Equatable {
    let tournamentId: String
    let matchId: String
    let projectionVersion: Int
    let sessionVersion: Int
    let status: String
    let checkpoint: Int?
    let probabilities: [Double]
    let historyAttempts: [Int]
    let teamIds: [String]
    let scores: [Int?]
    let winnerTeamId: String?

    init(score: GhostScoreDTO, prediction: GhostPrediction?) {
        tournamentId = score.tournamentId
        matchId = score.matchId
        projectionVersion = score.projectionVersion
        sessionVersion = score.sessionVersion
        status = score.status.rawValue
        checkpoint = prediction?.checkpoint
        probabilities = prediction?.probabilities ?? []
        historyAttempts = prediction?.historyAttempts ?? []
        teamIds = score.teams.map(\.id)
        scores = score.teams.map { score.canShowScores ? $0.score : nil }
        winnerTeamId = score.winnerTeamId
    }

    static func record(_ state: GhostDisplayedState?) {
        guard ProcessInfo.processInfo.arguments.contains("-ghost-observe") else { return }
        let file = URL.cachesDirectory.appending(path: "ghost-displayed.json")
        guard let state else {
            try? FileManager.default.removeItem(at: file)
            return
        }
        try? JSONEncoder().encode(state).write(to: file, options: .atomic)
    }
}
#endif
