//
//  LiveScoringDTO.swift
//  Ruski Report
//

import Foundation

nonisolated struct ScoringPhaseDTO: Codable, Equatable {
    let kind: String
    let overtimeRound: Int
}

nonisolated struct ScoringPlayerDTO: Codable, Equatable {
    let playerId: String
    let displayName: String
    let rosterMembershipId: String
    let rosterSlot: Int
}

nonisolated struct ScoringParticipantDTO: Codable, Equatable {
    let side: Int
    let teamId: String
    let displayName: String
    let score: Int?
    let players: [ScoringPlayerDTO]
}

nonisolated struct ScoringAssignmentDTO: Codable, Equatable {
    let tournamentId: String
    let tournamentName: String
    let matchId: String
    let participants: [ScoringParticipantDTO]
    let status: String
    let phase: ScoringPhaseDTO?
    let ownership: String
}

nonisolated struct ScoringTurnDTO: Codable, Equatable {
    let turnNumber: Int
    let teamTurnOrder: Int
    let shotInTeamTurn: Int
}

nonisolated struct ScoringMatchStateDTO: Codable, Equatable {
    let tournamentId: String
    let matchId: String
    let sessionId: String
    let version: Int
    let projectionVersion: Int
    let participants: [ScoringParticipantDTO]
    let status: String
    let scoreAvailability: String
    let phase: ScoringPhaseDTO?
    let turn: ScoringTurnDTO?
    let suggestedPlayerId: String?
    let undoTargetSequence: Int?
    let allowedActions: [String]
}

nonisolated struct ScoringLeaseDTO: Codable, Equatable {
    let kind: String
    let fencingToken: String?
    let expiresAt: String?
    let reason: String?
}

nonisolated struct ScoringSessionViewDTO: Codable, Equatable {
    let state: ScoringMatchStateDTO
    let lease: ScoringLeaseDTO
}

nonisolated struct ScoringLeaseRequestDTO: Codable, Equatable {
    let fencingToken: String
}

nonisolated struct ScoringLeaseReleaseDTO: Codable, Equatable {
    let released: Bool
}

nonisolated struct EmptyScoringRequestDTO: Codable, Equatable {}

nonisolated struct ScoringActionDTO: Codable, Equatable {
    let kind: String
    let teamId: String?
    let playerId: String?
    let outcome: String?
    let classification: String?
    let targetSequence: Int?
}

nonisolated struct ScoringCommandDTO: Codable, Equatable {
    let commandId: String
    let expectedVersion: Int
    let fencingToken: String
    let action: ScoringActionDTO
}

nonisolated struct ScoringReceiptDTO: Codable, Equatable {
    let commandId: String
    let acceptedVersion: Int
    let projectionVersion: Int
    let stateAfterCommand: ScoringMatchStateDTO
}

nonisolated struct ScoringRestoredScoreDTO: Codable, Equatable {
    let teamId: String
    let score: Int
}

nonisolated struct ScoringUndoPreviewDTO: Codable, Equatable {
    let version: Int
    let targetSequence: Int
    let action: ScoringActionDTO
    let restoredPhase: ScoringPhaseDTO
    let restoredScores: [ScoringRestoredScoreDTO]
    let restoredSuggestedPlayerId: String?
    let restoredTurn: ScoringTurnDTO?
}

nonisolated struct ScoringHistoryEntryDTO: Codable, Equatable {
    let sequence: Int
    let action: ScoringActionDTO
    let occurrenceId: String?
    let phase: ScoringPhaseDTO?
    let turn: ScoringTurnDTO?
    let voided: Bool
}

nonisolated struct ScoringHistoryPageDTO: Codable, Equatable {
    let version: Int
    let entries: [ScoringHistoryEntryDTO]
    let nextCursor: String?
}
