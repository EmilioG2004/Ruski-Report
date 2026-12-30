//
//  ScorerAuthenticationDTO.swift
//  Ruski Report
//

import Foundation

nonisolated struct ScorerActivationRequestDTO: Encodable, Equatable {
    let token: String
    let password: String
}

nonisolated struct ScorerLoginRequestDTO: Encodable, Equatable {
    let loginName: String
    let password: String
}

nonisolated struct ScorerProfileDTO: Decodable, Equatable {
    let scorerId: String
    let displayName: String
}

nonisolated struct ScorerSessionDTO: Decodable, Equatable {
    let profile: ScorerProfileDTO
    let expiresAt: String
}

nonisolated struct IssuedScorerSessionDTO: Decodable, Equatable {
    let profile: ScorerProfileDTO
    let expiresAt: String
    let accessToken: String
}
