#if DEBUG && GHOST_PREVIEW
import Foundation

nonisolated protocol GhostPreviewLoading: Sendable {
    func score() async throws -> GhostScoreDTO
    func forecast() async throws -> GhostForecastEnvelopeDTO
}

nonisolated private final class RejectPreviewRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

// Dedicated loopback test server. Never share AppServices, scorer credentials,
// account cookies or the bundled API URL with this disposable spectator.
nonisolated final class GhostPreviewRepository: GhostPreviewLoading {
    private struct Configuration: Decodable {
        let port: Int
        let token: String
    }

    private let root: URL
    private let token: String
    private let session: URLSession

    static func configured() throws -> GhostPreviewRepository {
        let url = URL.cachesDirectory.appending(path: "ghost-preview.json")
        return try GhostPreviewRepository(data: Data(contentsOf: url))
    }

    init(data: Data, configuration: URLSessionConfiguration = .ephemeral) throws {
        let input = try JSONDecoder().decode(Configuration.self, from: data)
        guard (1...65535).contains(input.port),
              let root = URL(string: "http://127.0.0.1:\(input.port)/v1/"),
              !input.token.isEmpty, input.token.utf8.allSatisfy({ (33...126).contains($0) })
        else { throw URLError(.badURL) }
        self.root = root
        token = input.token
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.connectionProxyDictionary = [:]
        configuration.timeoutIntervalForRequest = 1
        configuration.timeoutIntervalForResource = 2
        session = URLSession(configuration: configuration, delegate: RejectPreviewRedirects(), delegateQueue: nil)
    }

    deinit { session.invalidateAndCancel() }

    func score() async throws -> GhostScoreDTO {
        try await get("score")
    }

    func forecast() async throws -> GhostForecastEnvelopeDTO {
        try await get("forecast")
    }

    private func get<T: Decodable>(_ component: String) async throws -> T {
        let url = root.appending(path: component)
        var request = URLRequest(url: url)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        let (data, response) = try await session.data(for: request)
        guard response.url == url, (response as? HTTPURLResponse)?.statusCode == 200
        else { throw URLError(.badServerResponse) }
        return try JSONDecoder().decode(T.self, from: data)
    }
}
#endif
