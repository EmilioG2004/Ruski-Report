//
//  ScorerAuthenticationMapper.swift
//  Ruski Report
//

import Foundation

nonisolated enum ScorerAuthenticationMapper {
    static func profile(_ dto: ScorerProfileDTO) -> ScorerProfile {
        ScorerProfile(id: dto.scorerId, displayName: dto.displayName)
    }

    static func session(_ dto: ScorerSessionDTO) -> ScorerSessionDetails {
        ScorerSessionDetails(
            profile: profile(dto.profile),
            expiresAt: dto.expiresAt
        )
    }

    static func issuedSession(
        _ dto: IssuedScorerSessionDTO
    ) -> IssuedScorerSession {
        IssuedScorerSession(
            session: ScorerSessionDetails(
                profile: profile(dto.profile),
                expiresAt: dto.expiresAt
            ),
            accessToken: dto.accessToken
        )
    }
}

nonisolated enum ScorerAuthenticationErrorMapper {
    static func map(_ error: Error) -> ScorerAuthenticationFailure {
        if let failure = error as? ScorerAuthenticationFailure {
            return failure
        }
        guard let appError = error as? AppError else {
            return .serviceUnavailable
        }
        switch appError {
        case .networkUnavailable:
            return .networkUnavailable
        case .secureStorage:
            return .secureStorageUnavailable
        case .badStatus(let statusCode, _):
            return statusCode == 401 ? .sessionUnavailable : .serviceUnavailable
        case .backend(let code, _, let details):
            let reasonCodes = Set(details.compactMap(\.code))
            if reasonCodes.contains("SCORER_CREDENTIALS_INVALID") {
                return .invalidCredentials
            }
            if reasonCodes.contains("SCORER_TOKEN_INVALID") {
                return .invalidInvitation
            }
            if code == "RATE_LIMITED" ||
                reasonCodes.contains("SCORER_RATE_LIMITED") {
                return .rateLimited
            }
            if code == "UNAUTHORIZED" ||
                reasonCodes.contains("SCORER_AUTH_REQUIRED") {
                return .sessionUnavailable
            }
            return .serviceUnavailable
        case .invalidURL, .badResponse, .encodingFailed, .decodingFailed,
             .unsupported:
            return .serviceUnavailable
        }
    }

    static func isAuthorizationLoss(_ error: Error) -> Bool {
        map(error) == .sessionUnavailable
    }
}
