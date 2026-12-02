import Testing
@testable import Ruski_Report

@MainActor
struct RemoteScorerAuthenticationRepositoryTests {
    @Test func activationAndLoginUseOnlyTheIssuanceClient() async throws {
        let issuance = RecordingAPIClient()
        let session = RecordingAPIClient()
        issuance.responses["scoring/v1/auth/activate"] = issuedDTO
        issuance.responses["scoring/v1/auth/login"] = issuedDTO
        let repository = RemoteScorerAuthenticationRepository(
            issuanceAPIClient: issuance,
            sessionAPIClient: session
        )

        let activated = try await repository.activate(
            token: "invite-token",
            password: "password-123"
        )
        let loggedIn = try await repository.login(
            loginName: "table.one",
            password: "password-123"
        )

        #expect(activated == loggedIn)
        #expect(issuance.requestedPaths == [
            "scoring/v1/auth/activate",
            "scoring/v1/auth/login"
        ])
        #expect(session.requestedPaths.isEmpty)
        #expect(
            issuance.postedBodies["scoring/v1/auth/activate"] as?
                ScorerActivationRequestDTO ==
                ScorerActivationRequestDTO(
                    token: "invite-token",
                    password: "password-123"
                )
        )
        #expect(
            issuance.postedBodies["scoring/v1/auth/login"] as?
                ScorerLoginRequestDTO ==
                ScorerLoginRequestDTO(
                    loginName: "table.one",
                    password: "password-123"
                )
        )
    }

    @Test func restoreAndSignOutUseOnlyTheAuthorizedSessionClient() async throws {
        let issuance = RecordingAPIClient()
        let session = RecordingAPIClient()
        session.responses["scoring/v1/auth/session"] = ScorerSessionDTO(
            profile: issuedDTO.profile,
            expiresAt: issuedDTO.expiresAt
        )
        let repository = RemoteScorerAuthenticationRepository(
            issuanceAPIClient: issuance,
            sessionAPIClient: session
        )

        let restored = try await repository.currentSession()
        try await repository.signOut()

        #expect(restored.profile.id == "scorer-1")
        #expect(session.requestedPaths == [
            "scoring/v1/auth/session",
            "scoring/v1/auth/session"
        ])
        #expect(session.requestedMethods["scoring/v1/auth/session"] == "DELETE")
        #expect(issuance.requestedPaths.isEmpty)
    }

    private var issuedDTO: IssuedScorerSessionDTO {
        IssuedScorerSessionDTO(
            profile: ScorerProfileDTO(
                scorerId: "scorer-1",
                displayName: "Table One"
            ),
            expiresAt: "2026-11-27T18:00:00.000Z",
            accessToken: "opaque-session"
        )
    }
}
