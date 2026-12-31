#if DEBUG && SCORING_REHEARSAL
import Foundation
import SwiftUI

// Only the disposable scorer build can receive scripted synthetic actions.
// Commands use the same DTOs, repository, receipt mapper and scorecard as M7.
private nonisolated struct RehearsalAccess: Decodable, RequestAuthorizer {
    let port: Int
    let token: String

    func authorize(_ request: inout URLRequest) async throws {
        guard request.url?.host == "127.0.0.1", request.url?.port == port,
              APIAccountScope.scorekeeper.permits(request.url) else { throw URLError(.badURL) }
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
}

private nonisolated struct RehearsalStep: Decodable {
    let synthetic: Bool
    let sessionId: String?
    let command: ScoringCommandDTO?
}

private nonisolated struct RehearsalAck: Encodable {
    let commandId: String
    let sessionId: String
    let version: Int
    let projectionVersion: Int
    let scores: [String: Int?]
}

struct RehearsalScorerView: View {
    @State private var state: ScoringMatchState?
    @State private var disconnected = false

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Label(disconnected ? "Reconnecting" : "Synthetic scoring session",
                          systemImage: disconnected ? "wifi.slash" : "testtube.2")
                    if let state {
                        Text("Version \(state.version) · Projection \(state.projectionVersion)")
                            .font(.footnote.monospacedDigit())
                    }
                }
                if let state {
                    ScoringScorecardView(
                        state: state, ownsLease: false, transportState: .ready,
                        historyState: .idle, undoPreview: nil, errorMessage: nil,
                        onSubmit: { _ in }, onLoadMoreHistory: {}, onRequestUndo: {},
                        onConfirmUndo: {}, onCancelUndo: {}, onRetry: {}
                    )
                }
            }
            .navigationTitle("Scorekeeper")
        }
        .task { await run() }
    }

    private func run() async {
        let file = URL.cachesDirectory.appending(path: "scoring-rehearsal.json")
        guard let data = try? Data(contentsOf: file),
              let access = try? JSONDecoder().decode(RehearsalAccess.self, from: data),
              (1024...65535).contains(access.port), !access.token.isEmpty,
              let url = URL(string: "http://127.0.0.1:\(access.port)/api") else {
            disconnected = true
            return
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 10
        let session = URLSession(configuration: configuration,
                                 delegate: AccountScopedRedirectDelegate(scope: .scorekeeper),
                                 delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let api = URLSessionAPIClient(baseURL: url, session: session, authorizer: access)
        let repository = RemoteScoringRepository(apiClient: api)
        let feed = "scoring/v1/rehearsal"
        while !Task.isCancelled {
            do {
                let step: RehearsalStep = try await api.get(feed)
                guard step.synthetic else { return }
                disconnected = false
                if let command = step.command, let id = step.sessionId, UUID(uuidString: id) != nil {
                    let receipt = try await repository.submit(
                        sessionId: id,
                        command: ScoringCommand(
                            commandId: command.commandId, expectedVersion: command.expectedVersion,
                            fencingToken: command.fencingToken, action: try LiveScoringMapper.action(command.action)
                        )
                    )
                    let next = receipt.stateAfterCommand
                    guard receipt.commandId == command.commandId, next.sessionId == id,
                          receipt.acceptedVersion == command.expectedVersion + 1,
                          next.version == receipt.acceptedVersion,
                          next.projectionVersion == receipt.projectionVersion else { return }
                    state = next
                    let ack = RehearsalAck(
                        commandId: receipt.commandId, sessionId: id, version: next.version,
                        projectionVersion: next.projectionVersion,
                        scores: Dictionary(uniqueKeysWithValues: next.participants.all.map { ($0.id, $0.score) })
                    )
                    let _: Bool = try await api.post(feed + "/ack", body: ack)
                    continue
                }
            } catch {
                disconnected = true
            }
            try? await Task.sleep(for: .milliseconds(disconnected ? 300 : 50))
        }
    }
}
#endif
