import Testing
@testable import Ruski_Report

@MainActor
struct ScorerSessionStoreTests {
    @Test func invitedScorerActivatesAndPersistsOnlyTheScoringToken() async throws {
        let scoringCredentials = InMemorySessionCredentialStore()
        let accountCredentials = InMemorySessionCredentialStore(
            token: "public-account-token"
        )
        let repository = StubScorerAuthenticationRepository()
        let store = ScorerSessionStore(
            authentication: repository,
            credentials: scoringCredentials
        )

        try await store.activate(
            invitationToken: "invite-token",
            password: "password-123"
        )

        #expect(store.current == .signedIn(scorerDetails))
        #expect(await scoringCredentials.accessToken() == "scorer-token")
        #expect(await accountCredentials.accessToken() == "public-account-token")
        #expect(repository.activatedToken == "invite-token")
        #expect(repository.activatedPassword == "password-123")
    }

    @Test func publicAndScoringSignOutStateRemainIndependent() async throws {
        let publicCredentials = InMemorySessionCredentialStore()
        let scoringCredentials = InMemorySessionCredentialStore()
        let publicStore = AccountSessionStore(
            authentication: IsolatedAccountAuthenticationRepository(),
            credentials: publicCredentials
        )
        let scoringStore = ScorerSessionStore(
            authentication: StubScorerAuthenticationRepository(),
            credentials: scoringCredentials
        )
        try await publicStore.signIn(
            displayName: "Community User",
            password: "public-password"
        )
        try await scoringStore.signIn(
            loginName: "table.one",
            password: "scoring-password"
        )

        try await publicStore.signOut()
        #expect(scoringStore.current == .signedIn(scorerDetails))
        #expect(await scoringCredentials.accessToken() == "scorer-token")

        try await scoringStore.signOut()
        #expect(await publicStore.currentSession() == .guest)
        #expect(await publicCredentials.accessToken() == nil)
        #expect(scoringStore.current == .signedOut)
    }

    @Test func restoresAPersistedScoringSessionOnce() async {
        let credentials = InMemorySessionCredentialStore(token: "scorer-token")
        let repository = StubScorerAuthenticationRepository()
        let store = ScorerSessionStore(
            authentication: repository,
            credentials: credentials
        )

        await store.restoreSession()
        await store.restoreSession()

        #expect(store.current == .signedIn(scorerDetails))
        #expect(repository.currentSessionCallCount == 1)
        #expect(store.activity == .idle)
    }

    @Test func revokedExpiredOrDisabledSessionClearsOnlyScoringCredentials() async {
        let scoringCredentials = InMemorySessionCredentialStore(
            token: "revoked-scorer-token"
        )
        let publicCredentials = InMemorySessionCredentialStore(
            token: "public-account-token"
        )
        let repository = StubScorerAuthenticationRepository(
            currentSessionResult: .failure(authorizationLoss())
        )
        let store = ScorerSessionStore(
            authentication: repository,
            credentials: scoringCredentials
        )

        await store.restoreSession()

        #expect(store.current == .signedOut)
        #expect(store.lastFailure == .sessionUnavailable)
        #expect(await scoringCredentials.accessToken() == nil)
        #expect(await publicCredentials.accessToken() == "public-account-token")
    }

    @Test func networkRestoreFailureRetainsCredentialForExplicitRetry() async {
        let credentials = InMemorySessionCredentialStore(token: "scorer-token")
        let repository = StubScorerAuthenticationRepository(
            currentSessionResult: .failure(
                AppError.networkUnavailable("private network detail")
            )
        )
        let store = ScorerSessionStore(
            authentication: repository,
            credentials: credentials
        )

        await store.restoreSession()

        #expect(store.current == .signedOut)
        #expect(store.lastFailure == .networkUnavailable)
        #expect(await credentials.accessToken() == "scorer-token")
    }

    @Test func transientRestoreRetriesOnTheNextForegroundAttempt() async {
        let credentials = InMemorySessionCredentialStore(token: "scorer-token")
        let repository = RetryingScorerAuthenticationRepository(results: [
            .failure(AppError.networkUnavailable("Offline")),
            .success(scorerDetails)
        ])
        let store = ScorerSessionStore(
            authentication: repository,
            credentials: credentials
        )

        await store.restoreSession()
        #expect(store.current == .signedOut)
        #expect(store.lastFailure == .networkUnavailable)
        #expect(await credentials.accessToken() == "scorer-token")

        await store.restoreSession()
        #expect(store.current == .signedIn(scorerDetails))
        #expect(store.lastFailure == nil)
        #expect(repository.currentSessionCallCount == 2)
    }

    @Test func cancelledRestoreCanRetryWithoutClearingCredential() async {
        let credentials = InMemorySessionCredentialStore(token: "scorer-token")
        let repository = RetryingScorerAuthenticationRepository(results: [
            .failure(CancellationError()),
            .success(scorerDetails)
        ])
        let store = ScorerSessionStore(
            authentication: repository,
            credentials: credentials
        )

        await store.restoreSession()
        await store.restoreSession()

        #expect(store.current == .signedIn(scorerDetails))
        #expect(await credentials.accessToken() == "scorer-token")
        #expect(repository.currentSessionCallCount == 2)
    }

    @Test func localScoringSignOutCompletesWhenRemoteRevocationFails() async throws {
        let credentials = InMemorySessionCredentialStore(token: "scorer-token")
        let repository = StubScorerAuthenticationRepository(
            signOutError: AppError.networkUnavailable("offline")
        )
        let store = ScorerSessionStore(
            initialSession: .signedIn(scorerDetails),
            authentication: repository,
            credentials: credentials
        )

        try await store.signOut()

        #expect(store.current == .signedOut)
        #expect(await credentials.accessToken() == nil)
    }

    @Test func formPublishesOnlyPrivacySafeFailureAndClearsPassword() async {
        let unsafe = AppError.backend(
            code: "UNAUTHORIZED",
            message: "login table.one used private password",
            details: [
                AppErrorDetail(
                    code: "SCORER_CREDENTIALS_INVALID",
                    message: "private password detail",
                    path: nil
                )
            ]
        )
        let store = ScorerSessionStore(
            authentication: StubScorerAuthenticationRepository(
                loginResult: .failure(unsafe)
            ),
            credentials: InMemorySessionCredentialStore()
        )
        let form = ScorerSessionFormModel(session: store)
        form.loginName = "table.one"
        form.password = "private-password"

        #expect(await !form.submit())
        #expect(
            form.errorMessage ==
                ScorerAuthenticationFailure.invalidCredentials.errorDescription
        )
        #expect(form.password.isEmpty)
        #expect(form.errorMessage?.contains("table.one") == false)
        #expect(form.errorMessage?.contains("private-password") == false)
    }
}

private let scorerDetails = ScorerSessionDetails(
    profile: ScorerProfile(id: "scorer-1", displayName: "Table One"),
    expiresAt: "2026-11-27T18:00:00.000Z"
)

private let issuedScorerSession = IssuedScorerSession(
    session: scorerDetails,
    accessToken: "scorer-token"
)

private func authorizationLoss() -> AppError {
    .backend(
        code: "UNAUTHORIZED",
        message: "Sign in with a scoring account to continue.",
        details: [
            AppErrorDetail(
                code: "SCORER_AUTH_REQUIRED",
                message: "Scorekeeper authentication is required.",
                path: nil
            )
        ]
    )
}

private final class StubScorerAuthenticationRepository:
    ScorerAuthenticationRepository {
    private let activationResult: Result<IssuedScorerSession, Error>
    private let loginResult: Result<IssuedScorerSession, Error>
    private let currentSessionResult: Result<ScorerSessionDetails, Error>
    private let signOutError: Error?

    private(set) var activatedToken: String?
    private(set) var activatedPassword: String?
    private(set) var currentSessionCallCount = 0

    init(
        activationResult: Result<IssuedScorerSession, Error> = .success(
            issuedScorerSession
        ),
        loginResult: Result<IssuedScorerSession, Error> = .success(
            issuedScorerSession
        ),
        currentSessionResult: Result<ScorerSessionDetails, Error> = .success(
            scorerDetails
        ),
        signOutError: Error? = nil
    ) {
        self.activationResult = activationResult
        self.loginResult = loginResult
        self.currentSessionResult = currentSessionResult
        self.signOutError = signOutError
    }

    func activate(
        token: String,
        password: String
    ) async throws -> IssuedScorerSession {
        activatedToken = token
        activatedPassword = password
        return try activationResult.get()
    }

    func login(
        loginName: String,
        password: String
    ) async throws -> IssuedScorerSession {
        try loginResult.get()
    }

    func currentSession() async throws -> ScorerSessionDetails {
        currentSessionCallCount += 1
        return try currentSessionResult.get()
    }

    func signOut() async throws {
        if let signOutError {
            throw signOutError
        }
    }
}

private final class IsolatedAccountAuthenticationRepository:
    AuthenticationRepository {
    func register(
        displayName: String,
        password: String
    ) async throws -> AuthenticatedAccountSession {
        accountSession(displayName: displayName)
    }

    func login(
        displayName: String,
        password: String
    ) async throws -> AuthenticatedAccountSession {
        accountSession(displayName: displayName)
    }

    func currentProfile() async throws -> UserProfile {
        accountSession(displayName: "Community User").profile
    }

    func signOut() async throws {}
    func deleteAccount() async throws {}

    private func accountSession(
        displayName: String
    ) -> AuthenticatedAccountSession {
        AuthenticatedAccountSession(
            profile: UserProfile(id: "user-1", displayName: displayName),
            token: "public-account-token",
            expiresAt: "2026-11-27T18:00:00.000Z"
        )
    }
}

private final class RetryingScorerAuthenticationRepository:
    ScorerAuthenticationRepository {
    private var results: [Result<ScorerSessionDetails, Error>]
    private(set) var currentSessionCallCount = 0

    init(results: [Result<ScorerSessionDetails, Error>]) {
        self.results = results
    }

    func activate(
        token: String,
        password: String
    ) async throws -> IssuedScorerSession {
        issuedScorerSession
    }

    func login(
        loginName: String,
        password: String
    ) async throws -> IssuedScorerSession {
        issuedScorerSession
    }

    func currentSession() async throws -> ScorerSessionDetails {
        currentSessionCallCount += 1
        guard !results.isEmpty else {
            throw AppError.unsupported("No restore result is available.")
        }
        return try results.removeFirst().get()
    }

    func signOut() async throws {}
}
