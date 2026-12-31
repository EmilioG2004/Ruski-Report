#if DEBUG && GHOST_PREVIEW
import Foundation
import Testing
@testable import Ruski_Report

@MainActor
struct GhostPreviewTests {
    private func score(_ overrides: [String: Any] = [:]) throws -> GhostScoreDTO {
        var json: [String: Any] = [
            "schemaVersion": 1, "synthetic": true, "tournamentId": "spring", "matchId": "one",
            "projectionVersion": 80, "sessionId": "session", "sessionVersion": 22,
            "status": "in_progress", "scoreAvailability": "partial",
            "teams": [["id": "b", "name": "The Longest Synthetic Team Name", "score": 4],
                      ["id": "a", "name": "First", "score": 5]]
        ]
        json.merge(overrides) { _, new in new }
        return try JSONDecoder().decode(GhostScoreDTO.self, from: JSONSerialization.data(withJSONObject: json))
    }

    private func forecast(
        _ overrides: [String: Any] = [:], synthetic: Bool = true
    ) throws -> GhostForecastEnvelopeDTO {
        var json: [String: Any] = [
            "tournamentId": "spring", "matchId": "one", "projectionVersion": 80,
            "sessionId": "session", "sessionVersion": 22, "checkpoint": 10,
            "modelVersion": "ghost-live-lead-v1", "teamIds": ["a", "b"],
            "probabilities": [0.665, 0.335], "historyAttempts": [31, 0],
            "issuedAt": "2026-12-30T20:40:30.500Z"
        ]
        json.merge(overrides) { _, new in new }
        let data = try JSONSerialization.data(withJSONObject: [
            "schemaVersion": 1, "synthetic": synthetic, "forecast": json
        ])
        return try JSONDecoder().decode(GhostForecastEnvelopeDTO.self, from: data)
    }

    @Test func reordersByTeamIDAndRoundsOnce() throws {
        let current = try GhostPreviewMapper.score(score())
        let envelope = try forecast()
        let mapped = try #require(GhostPreviewMapper.prediction(envelope, for: current))
        #expect(mapped.probabilities == [0.335, 0.665])
        #expect(mapped.historyAttempts == [0, 31])
        #expect(mapped.percent(at: 0) + mapped.percent(at: 1) == 100)
        let output = GhostDisplayedState(score: current, prediction: mapped)
        #expect(output.teamIds == ["b", "a"])
        #expect(output.scores == [4, 5])
        let json = String(decoding: try JSONEncoder().encode(output), as: UTF8.self)
        #expect(!json.contains("Synthetic Team"))
        #expect(!json.contains("sessionId"))
    }

    @Test func requiresSyntheticIdentityExactPublicationAndComplementaryChances() throws {
        let current = try score()
        let external = try forecast(synthetic: false)
        #expect(GhostPreviewMapper.prediction(external, for: current) == nil)
        #expect(throws: URLError.self) { try GhostPreviewMapper.score(score(["synthetic": false])) }
        #expect(throws: URLError.self) { try GhostPreviewMapper.score(score(["schemaVersion": 2])) }
        let mismatches: [[String: Any]] = [
            ["sessionId": "different"], ["sessionVersion": 21], ["projectionVersion": 79],
            ["matchId": "two"], ["tournamentId": "autumn"], ["checkpoint": 11],
            ["teamIds": ["a", "a"]], ["teamIds": ["a", "c"]], ["historyAttempts": [-1, 2]],
            ["probabilities": [0.7, 0.4]], ["probabilities": [-1, 2]], ["historyAttempts": [0]],
            ["issuedAt": "unknown"], ["modelVersion": "other"]
        ]
        for change in mismatches {
            let invalid = try forecast(change)
            #expect(GhostPreviewMapper.prediction(invalid, for: current) == nil)
        }
    }

    @Test func supportsPregameAndTwentyAndSuppressesUnsupportedStates() throws {
        let zero = try score(["teams": [
            ["id": "a", "name": "First", "score": 0], ["id": "b", "name": "New", "score": 0]
        ]])
        let start = try forecast(["checkpoint": 0, "probabilities": [0.5, 0.5],
                                  "modelVersion": "ghost-pregame-neutral-v1"])
        #expect(GhostPreviewMapper.prediction(start, for: zero)?.checkpoint == 0)
        let twenty = try forecast(["checkpoint": 20])
        let current = try score()
        #expect(GhostPreviewMapper.prediction(twenty, for: current)?.checkpoint == 20)
        #expect(GhostPreviewMapper.prediction(start, for: current) == nil)
        for status in ["scheduled", "cancelled", "forfeited", "bye", "final"] {
            let other = try score(["status": status])
            #expect(GhostPreviewMapper.prediction(twenty, for: other) == nil)
        }
        let bye = try GhostPreviewMapper.score(score([
            "status": "bye", "teams": [["id": "a", "name": "Advances"]], "winnerTeamId": "a"
        ]))
        #expect(!bye.canShowScores)
        let missing = try score(["scoreAvailability": "unrecorded"])
        #expect(GhostPreviewMapper.prediction(twenty, for: missing) == nil)
        #expect(GhostDisplayedState(score: missing, prediction: nil).scores == [nil, nil])
    }

    @Test func keepsTheScoreThroughFailuresSwitchesAndCorrections() async throws {
        let initial = try score()
        let switched = try score(["tournamentId": "autumn", "projectionVersion": 1])
        let final = try score(["status": "final", "projectionVersion": 81, "scoreAvailability": "complete",
                               "winnerTeamId": "a"])
        let corrected = try score(["status": "final", "projectionVersion": 82, "scoreAvailability": "complete",
                                   "winnerTeamId": "b"])
        let repository = try ScriptedPreview(
            scores: [initial, switched, final, corrected, initial],
            forecasts: [forecast(), forecast(), forecast()]
        )
        let controller = GhostPreviewController(repository: repository)
        await controller.refreshScore()
        await controller.refreshForecast()
        #expect(controller.prediction != nil)
        await controller.refreshScore()
        #expect(controller.score == switched)
        #expect(controller.prediction == nil)
        await controller.refreshForecast()
        #expect(controller.prediction == nil)
        await controller.refreshScore()
        #expect(controller.score?.winnerTeamId == "a")
        await controller.refreshScore()
        #expect(controller.score?.winnerTeamId == "b")
        await controller.refreshScore()
        #expect(controller.disconnected)
        #expect(controller.score == corrected)
        #expect(controller.prediction == nil)
    }

    @Test func missingOrFailedForecastNeverErasesOfficialScore() async throws {
        let initial = try score()
        let missing = GhostForecastEnvelopeDTO(schemaVersion: 1, synthetic: true, forecast: nil)
        let repository = try ScriptedPreview(scores: [initial, initial], forecasts: [forecast(), missing, forecast()])
        let controller = GhostPreviewController(repository: repository)
        await controller.refreshScore()
        await controller.refreshForecast()
        #expect(controller.prediction != nil)
        await controller.refreshForecast()
        #expect(controller.prediction == nil)
        await controller.refreshForecast()
        #expect(controller.prediction != nil)
        await controller.refreshForecast()
        #expect(controller.prediction == nil)
        #expect(controller.score == initial)
        #expect(!controller.disconnected)
        controller.disconnect()
        #expect(controller.disconnected)
        await controller.refreshScore()
        #expect(!controller.disconnected)
        await controller.refreshScore()
        #expect(controller.disconnected)
        #expect(controller.score == initial)
    }

    @Test func repositoryUsesDedicatedLoopbackTransportAndRejectsInvalidConfiguration() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [PreviewURLProtocol.self]
        let config = try JSONSerialization.data(withJSONObject: ["port": 34567, "token": UUID().uuidString])
        let repository = try GhostPreviewRepository(data: config, configuration: configuration)
        let result = try await repository.forecast()
        #expect(result.synthetic && result.forecast == nil)
        await #expect(throws: URLError.self) { try await repository.score() }
        for port in [-1, 0, 65536] {
            let invalid = try JSONSerialization.data(withJSONObject: ["port": port, "token": UUID().uuidString])
            #expect(throws: URLError.self) { try GhostPreviewRepository(data: invalid) }
        }
    }
}

private actor ScriptedPreview: GhostPreviewLoading {
    private var scores: [GhostScoreDTO]
    private var forecasts: [GhostForecastEnvelopeDTO]

    init(scores: [GhostScoreDTO], forecasts: [GhostForecastEnvelopeDTO]) {
        self.scores = scores
        self.forecasts = forecasts
    }

    func score() throws -> GhostScoreDTO {
        guard !scores.isEmpty else { throw URLError(.timedOut) }
        return scores.removeFirst()
    }

    func forecast() throws -> GhostForecastEnvelopeDTO {
        guard !forecasts.isEmpty else { throw URLError(.timedOut) }
        return forecasts.removeFirst()
    }
}

private final class PreviewURLProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url,
              url.scheme == "http", url.host == "127.0.0.1", url.port == 34567,
              request.value(forHTTPHeaderField: "Authorization")?.hasPrefix("Bearer ") == true,
              request.value(forHTTPHeaderField: "Cache-Control") == "no-store",
              request.value(forHTTPHeaderField: "Cookie") == nil,
              let response = HTTPURLResponse(url: url, statusCode: url.path == "/v1/forecast" ? 200 : 403,
                                             httpVersion: nil, headerFields: nil) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"schemaVersion":1,"synthetic":true,"forecast":null}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
#endif
