//
//  RequestAuthorizer.swift
//  Ruski Report
//

import Foundation

nonisolated protocol RequestAuthorizer {
    func authorize(_ request: inout URLRequest) async throws
}

nonisolated struct NoopRequestAuthorizer: RequestAuthorizer {
    func authorize(_ request: inout URLRequest) async throws {}
}

nonisolated enum APIAccountScope: Sendable {
    case publicAccount
    case scorekeeper

    func permits(_ url: URL?) -> Bool {
        guard let url else { return false }
        let components = url.standardized.pathComponents.filter { $0 != "/" }.map { $0.lowercased() }
        switch self {
        case .scorekeeper:
            return components.starts(with: ["api", "scoring", "v1"])
        case .publicAccount:
            return !components.starts(with: ["api", "scoring"])
        }
    }
}

nonisolated final class AccountScopedRedirectDelegate: NSObject, URLSessionTaskDelegate {
    private let scope: APIAccountScope

    init(scope: APIAccountScope) {
        self.scope = scope
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        guard let origin = task.originalRequest?.url, let destination = request.url,
              origin.scheme == destination.scheme, origin.host == destination.host,
              origin.port == destination.port, scope.permits(destination) else {
            completionHandler(nil)
            return
        }
        completionHandler(request)
    }
}

nonisolated final class BearerTokenRequestAuthorizer: RequestAuthorizer {
    private let credentials: any SessionCredentialStore
    private let scope: APIAccountScope

    init(credentials: any SessionCredentialStore, scope: APIAccountScope = .publicAccount) {
        self.credentials = credentials
        self.scope = scope
    }

    func authorize(_ request: inout URLRequest) async throws {
        guard scope.permits(request.url) else {
            throw AppError.unsupported("Use the account associated with this request.")
        }
        guard let token = try await credentials.accessToken() else {
            return
        }

        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
}
