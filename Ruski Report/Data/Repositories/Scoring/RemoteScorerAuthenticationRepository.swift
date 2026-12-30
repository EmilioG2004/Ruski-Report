//
//  RemoteScorerAuthenticationRepository.swift
//  Ruski Report
//

import Foundation

nonisolated final class RemoteScorerAuthenticationRepository:
    ScorerAuthenticationRepository {
    private let issuanceAPIClient: any APIClient
    private let sessionAPIClient: any APIClient

    init(
        issuanceAPIClient: any APIClient,
        sessionAPIClient: any APIClient
    ) {
        self.issuanceAPIClient = issuanceAPIClient
        self.sessionAPIClient = sessionAPIClient
    }

    func activate(
        token: String,
        password: String
    ) async throws -> IssuedScorerSession {
        let dto: IssuedScorerSessionDTO = try await issuanceAPIClient.post(
            "scoring/v1/auth/activate",
            body: ScorerActivationRequestDTO(token: token, password: password)
        )
        return ScorerAuthenticationMapper.issuedSession(dto)
    }

    func login(
        loginName: String,
        password: String
    ) async throws -> IssuedScorerSession {
        let dto: IssuedScorerSessionDTO = try await issuanceAPIClient.post(
            "scoring/v1/auth/login",
            body: ScorerLoginRequestDTO(
                loginName: loginName,
                password: password
            )
        )
        return ScorerAuthenticationMapper.issuedSession(dto)
    }

    func currentSession() async throws -> ScorerSessionDetails {
        let dto: ScorerSessionDTO = try await sessionAPIClient.get(
            "scoring/v1/auth/session"
        )
        return ScorerAuthenticationMapper.session(dto)
    }

    func signOut() async throws {
        try await sessionAPIClient.delete("scoring/v1/auth/session")
    }
}
