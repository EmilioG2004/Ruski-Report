//
//  PreviewScorerAuthenticationRepository.swift
//  Ruski Report
//

import Foundation

nonisolated final class PreviewScorerAuthenticationRepository:
    ScorerAuthenticationRepository {
    private let session: ScorerSessionDetails

    init(
        session: ScorerSessionDetails = ScorerSessionDetails(
            profile: ScorerProfile(
                id: "00000000-0000-4000-8000-000000000001",
                displayName: "Preview Scorer"
            ),
            expiresAt: "2099-01-01T00:00:00.000Z"
        )
    ) {
        self.session = session
    }

    func activate(
        token: String,
        password: String
    ) async throws -> IssuedScorerSession {
        issuedSession()
    }

    func login(
        loginName: String,
        password: String
    ) async throws -> IssuedScorerSession {
        issuedSession()
    }

    func currentSession() async throws -> ScorerSessionDetails {
        session
    }

    func signOut() async throws {}

    private func issuedSession() -> IssuedScorerSession {
        IssuedScorerSession(
            session: session,
            accessToken: "preview-scoring-session-token"
        )
    }
}
