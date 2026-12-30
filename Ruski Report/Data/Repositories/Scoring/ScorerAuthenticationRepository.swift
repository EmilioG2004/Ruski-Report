//
//  ScorerAuthenticationRepository.swift
//  Ruski Report
//

import Foundation

nonisolated protocol ScorerAuthenticationRepository {
    func activate(
        token: String,
        password: String
    ) async throws -> IssuedScorerSession

    func login(
        loginName: String,
        password: String
    ) async throws -> IssuedScorerSession

    func currentSession() async throws -> ScorerSessionDetails
    func signOut() async throws
}
