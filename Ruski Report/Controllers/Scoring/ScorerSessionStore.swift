//
//  ScorerSessionStore.swift
//  Ruski Report
//

import Combine
import Foundation

@MainActor
final class ScorerSessionStore: ObservableObject {
    @Published private(set) var current: ScorerSession
    @Published private(set) var activity: ScorerSessionActivity = .idle
    @Published private(set) var lastFailure: ScorerAuthenticationFailure?

    private let authentication: any ScorerAuthenticationRepository
    private let credentials: any SessionCredentialStore
    private let logger: any AppLogger
    private var restoreInFlight = false
    private var restorationComplete = false

    init(
        initialSession: ScorerSession = .signedOut,
        authentication: any ScorerAuthenticationRepository,
        credentials: any SessionCredentialStore,
        logger: any AppLogger = NoopAppLogger()
    ) {
        current = initialSession
        restorationComplete = initialSession.isAuthenticated
        self.authentication = authentication
        self.credentials = credentials
        self.logger = logger
    }

    func restoreSession() async {
        guard !restoreInFlight, !restorationComplete else {
            return
        }
        restoreInFlight = true
        activity = .restoring
        defer {
            restoreInFlight = false
            activity = .idle
        }

        do {
            guard try await credentials.accessToken() != nil else {
                current = .signedOut
                lastFailure = nil
                restorationComplete = true
                return
            }
            let session = try await authentication.currentSession()
            current = .signedIn(session)
            lastFailure = nil
            restorationComplete = true
            logger.log(
                .info,
                "Scoring session restored",
                metadata: ["scope": "scoring"]
            )
        } catch {
            let failure = ScorerAuthenticationErrorMapper.map(error)
            current = .signedOut
            if ScorerAuthenticationErrorMapper.isAuthorizationLoss(error) {
                lastFailure = .sessionUnavailable
                await clearInvalidCredential()
                restorationComplete = true
            } else {
                lastFailure = failure
                // Offline and cancelled restoration attempts retain the
                // credential and remain eligible for the next foreground.
                restorationComplete = false
            }
            logger.log(
                .warning,
                "Unable to restore scoring session",
                metadata: ["operation": "scorer_session_restore"]
            )
        }
    }

    func activate(invitationToken: String, password: String) async throws {
        try await authenticate {
            try await authentication.activate(
                token: invitationToken,
                password: password
            )
        }
    }

    func signIn(loginName: String, password: String) async throws {
        try await authenticate {
            try await authentication.login(
                loginName: loginName,
                password: password
            )
        }
    }

    func signOut() async throws {
        activity = .signingOut
        defer { activity = .idle }

        do {
            try await authentication.signOut()
        } catch {
            logger.log(
                .warning,
                "Unable to revoke remote scoring session",
                metadata: ["operation": "scorer_session_revoke"]
            )
        }

        current = .signedOut
        lastFailure = nil
        restorationComplete = true
        do {
            try await credentials.clearAccessToken()
        } catch {
            let failure = ScorerAuthenticationErrorMapper.map(error)
            lastFailure = failure
            throw failure
        }
        logger.log(
            .info,
            "Scoring session signed out",
            metadata: ["scope": "scoring"]
        )
    }

    /// Clears only the scoring identity after a scoring endpoint reports that
    /// its bearer is expired, revoked, or disabled.
    func invalidateSession() async {
        current = .signedOut
        lastFailure = .sessionUnavailable
        restorationComplete = true
        await clearInvalidCredential()
    }

    @discardableResult
    func invalidateIfAuthorizationLost(_ error: Error) async -> Bool {
        guard ScorerAuthenticationErrorMapper.isAuthorizationLoss(error) else {
            return false
        }
        await invalidateSession()
        return true
    }

    private func authenticate(
        operation: () async throws -> IssuedScorerSession
    ) async throws {
        activity = .authenticating
        lastFailure = nil
        defer { activity = .idle }

        do {
            let issued = try await operation()
            try await credentials.saveAccessToken(issued.accessToken)
            current = .signedIn(issued.session)
            restorationComplete = true
            logger.log(
                .info,
                "Scoring session authenticated",
                metadata: ["scope": "scoring"]
            )
        } catch {
            current = .signedOut
            let failure = ScorerAuthenticationErrorMapper.map(error)
            lastFailure = failure
            throw failure
        }
    }

    private func clearInvalidCredential() async {
        do {
            try await credentials.clearAccessToken()
        } catch {
            lastFailure = .secureStorageUnavailable
            logger.log(
                .error,
                "Unable to clear invalid scoring credentials",
                metadata: ["operation": "scorer_credential_clear"]
            )
        }
    }
}
