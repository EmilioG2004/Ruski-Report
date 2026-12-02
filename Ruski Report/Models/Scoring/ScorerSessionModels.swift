//
//  ScorerSessionModels.swift
//  Ruski Report
//

import Foundation

nonisolated struct ScorerProfile: Identifiable, Equatable {
    let id: String
    let displayName: String
}

nonisolated struct ScorerSessionDetails: Equatable {
    let profile: ScorerProfile
    let expiresAt: String
}

nonisolated struct IssuedScorerSession: Equatable {
    let session: ScorerSessionDetails
    let accessToken: String
}

nonisolated enum ScorerSession: Equatable {
    case signedOut
    case signedIn(ScorerSessionDetails)

    var profile: ScorerProfile? {
        guard case .signedIn(let details) = self else {
            return nil
        }
        return details.profile
    }

    var isAuthenticated: Bool {
        profile != nil
    }
}

nonisolated enum ScorerSessionActivity: Equatable {
    case idle
    case restoring
    case authenticating
    case signingOut
}

nonisolated enum ScorerAuthenticationMode: String, CaseIterable, Identifiable {
    case signIn
    case activate

    var id: String { rawValue }

    var title: String {
        switch self {
        case .signIn:
            "Sign In"
        case .activate:
            "Activate Invite"
        }
    }
}

nonisolated enum ScorerAuthenticationFailure: Error, Equatable {
    case invalidCredentials
    case invalidInvitation
    case rateLimited
    case sessionUnavailable
    case networkUnavailable
    case secureStorageUnavailable
    case serviceUnavailable
}

extension ScorerAuthenticationFailure: LocalizedError {
    var errorDescription: String? {
        switch self {
        case .invalidCredentials:
            "The scoring account name or password is incorrect."
        case .invalidInvitation:
            "That scoring invitation is invalid or no longer available."
        case .rateLimited:
            "Too many sign-in attempts. Wait a moment and try again."
        case .sessionUnavailable:
            "Your scoring session expired or is no longer available. Sign in again."
        case .networkUnavailable:
            "Scoring requires an internet connection. Check your connection and try again."
        case .secureStorageUnavailable:
            "This device could not securely store the scoring session."
        case .serviceUnavailable:
            "The scoring service is unavailable. Try again."
        }
    }
}
