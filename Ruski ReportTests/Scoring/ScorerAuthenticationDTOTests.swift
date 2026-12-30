import Foundation
import Testing
@testable import Ruski_Report

struct ScorerAuthenticationDTOTests {
    @Test func decodesAndMapsIssuedAndRestoredSessions() throws {
        let issued = try JSONDecoder().decode(
            IssuedScorerSessionDTO.self,
            from: Data(
                #"{"profile":{"scorerId":"scorer-1","displayName":"Table One"},"expiresAt":"2026-11-27T18:00:00.000Z","accessToken":"opaque-session"}"#.utf8
            )
        )
        let restored = try JSONDecoder().decode(
            ScorerSessionDTO.self,
            from: Data(
                #"{"profile":{"scorerId":"scorer-1","displayName":"Table One"},"expiresAt":"2026-11-27T18:00:00.000Z"}"#.utf8
            )
        )

        #expect(
            ScorerAuthenticationMapper.issuedSession(issued) ==
                IssuedScorerSession(
                    session: ScorerSessionDetails(
                        profile: ScorerProfile(
                            id: "scorer-1",
                            displayName: "Table One"
                        ),
                        expiresAt: "2026-11-27T18:00:00.000Z"
                    ),
                    accessToken: "opaque-session"
                )
        )
        #expect(
            ScorerAuthenticationMapper.session(restored).profile.id ==
                "scorer-1"
        )
    }

    @Test func encodesExactActivationAndLoginBodies() throws {
        let activation = try jsonObject(
            ScorerActivationRequestDTO(
                token: "invite-token",
                password: "password-123"
            )
        )
        let login = try jsonObject(
            ScorerLoginRequestDTO(
                loginName: "table.one",
                password: "password-123"
            )
        )

        #expect(activation == [
            "token": "invite-token",
            "password": "password-123"
        ])
        #expect(login == [
            "loginName": "table.one",
            "password": "password-123"
        ])
    }

    @Test func mapsBackendReasonsToPrivacySafeScorerFailures() {
        let invalidCredentials = AppError.backend(
            code: "UNAUTHORIZED",
            message: "Unsafe internal authentication detail.",
            details: [
                AppErrorDetail(
                    code: "SCORER_CREDENTIALS_INVALID",
                    message: "Unsafe detail.",
                    path: nil
                )
            ]
        )
        let disabledOrRevoked = AppError.backend(
            code: "UNAUTHORIZED",
            message: "Unsafe account status detail.",
            details: [
                AppErrorDetail(
                    code: "SCORER_AUTH_REQUIRED",
                    message: "Unsafe detail.",
                    path: nil
                )
            ]
        )

        #expect(
            ScorerAuthenticationErrorMapper.map(invalidCredentials) ==
                .invalidCredentials
        )
        #expect(
            ScorerAuthenticationErrorMapper.map(disabledOrRevoked) ==
                .sessionUnavailable
        )
        #expect(
            ScorerAuthenticationErrorMapper.isAuthorizationLoss(
                disabledOrRevoked
            )
        )
        #expect(
            ScorerAuthenticationErrorMapper.map(
                AppError.networkUnavailable("private transport detail")
            ) == .networkUnavailable
        )
    }

    private func jsonObject<Value: Encodable>(
        _ value: Value
    ) throws -> [String: String] {
        let data = try JSONEncoder().encode(value)
        return try #require(
            JSONSerialization.jsonObject(with: data) as? [String: String]
        )
    }
}
