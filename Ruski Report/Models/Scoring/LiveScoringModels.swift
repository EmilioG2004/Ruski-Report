//
//  LiveScoringModels.swift
//  Ruski Report
//

import Foundation

nonisolated enum ScoringPhaseKind: String, Equatable {
    case guyToGuy = "guy2guy"
    case normal
    case redemption
    case overtime

    var title: String {
        switch self {
        case .guyToGuy:
            "Guy-to-Guy"
        case .normal:
            "Normal Play"
        case .redemption:
            "Redemption"
        case .overtime:
            "Overtime"
        }
    }
}

nonisolated struct ScoringPhase: Equatable {
    let kind: ScoringPhaseKind
    let overtimeRound: Int

    var title: String {
        switch kind {
        case .redemption where overtimeRound > 0:
            "Redemption · Overtime \(overtimeRound)"
        case .overtime:
            "Overtime \(overtimeRound)"
        default:
            kind.title
        }
    }
}

nonisolated struct ScoringPlayer: Identifiable, Equatable {
    let id: String
    let displayName: String
    let rosterMembershipId: String
    let rosterSlot: Int
}

nonisolated struct ScoringParticipant: Identifiable, Equatable {
    let side: Int
    let id: String
    let displayName: String
    let score: Int?
    let players: [ScoringPlayer]
}

nonisolated struct ScoringParticipants: Equatable {
    let first: ScoringParticipant
    let second: ScoringParticipant

    var all: [ScoringParticipant] { [first, second] }

    func participant(teamId: String) -> ScoringParticipant? {
        all.first { $0.id == teamId }
    }
}

nonisolated enum ScoringMatchStatus: String, Equatable {
    case scheduled
    case inProgress = "in_progress"
    case final

    var title: String {
        switch self {
        case .scheduled:
            "Scheduled"
        case .inProgress:
            "Live"
        case .final:
            "Final"
        }
    }
}

nonisolated enum ScoringScoreAvailability: String, Equatable {
    case notStarted = "not_started"
    case partial
    case complete
}

nonisolated enum ScoringAssignmentOwnership: String, Equatable {
    case available
    case ownedByThisSession = "owned_by_this_session"
    case busy

    var title: String {
        switch self {
        case .available:
            "Available"
        case .ownedByThisSession:
            "Resume"
        case .busy:
            "In Use"
        }
    }
}

nonisolated struct ScoringAssignment: Identifiable, Equatable {
    var id: String { matchId }

    let tournamentId: String
    let tournamentName: String
    let matchId: String
    let participants: ScoringParticipants
    let status: ScoringMatchStatus
    let phase: ScoringPhase?
    let ownership: ScoringAssignmentOwnership
}

nonisolated struct ScoringTurn: Equatable {
    let turnNumber: Int
    let teamTurnOrder: Int
    let shotInTeamTurn: Int
}

nonisolated enum ScoringActionKind: String, Equatable {
    case start
    case beginNormal = "begin_normal"
    case shot
    case vom
    case enterRedemption = "enter_redemption"
    case beginOvertime = "begin_overtime"
    case undo
    case finalize
}

nonisolated enum ScoringMissClassification: String, Equatable {
    case splashOut = "splash_out"
    case guy
    case di
    case tri
}

nonisolated enum ScoringShotOutcome: Equatable {
    case make
    case miss(classification: ScoringMissClassification?)
}

nonisolated enum ScoringAction: Equatable {
    case start
    case beginNormal(teamId: String)
    case shot(playerId: String, outcome: ScoringShotOutcome)
    case vom(playerId: String)
    case enterRedemption(teamId: String)
    case beginOvertime(teamId: String)
    case undo(targetSequence: Int)
    case finalize

    var kind: ScoringActionKind {
        switch self {
        case .start:
            .start
        case .beginNormal:
            .beginNormal
        case .shot:
            .shot
        case .vom:
            .vom
        case .enterRedemption:
            .enterRedemption
        case .beginOvertime:
            .beginOvertime
        case .undo:
            .undo
        case .finalize:
            .finalize
        }
    }
}

nonisolated struct ScoringMatchState: Equatable {
    let tournamentId: String
    let matchId: String
    let sessionId: String
    let version: Int
    let projectionVersion: Int
    let participants: ScoringParticipants
    let status: ScoringMatchStatus
    let scoreAvailability: ScoringScoreAvailability
    let phase: ScoringPhase?
    let turn: ScoringTurn?
    let suggestedPlayerId: String?
    let undoTargetSequence: Int?
    let allowedActions: [ScoringActionKind]
}

nonisolated struct ScoringOwnedLease: Equatable {
    let fencingToken: String
    let expiresAt: String
}

nonisolated enum ScoringReadOnlyReason: String, Equatable {
    case expired
    case otherWriter = "other_writer"
    case administratorTakeover = "administrator_takeover"
    case final
    case releaseUnconfirmed = "release_unconfirmed"
    case assignmentUnavailable = "assignment_unavailable"

    var title: String {
        switch self {
        case .expired:
            "The scoring lease expired. Refresh before continuing."
        case .otherWriter:
            "Another scorer currently controls this match."
        case .administratorTakeover:
            "An administrator took control of this match."
        case .final:
            "This match is final and can no longer be changed."
        case .releaseUnconfirmed:
            "The release could not be confirmed. Scoring is disabled until the server reconnects."
        case .assignmentUnavailable:
            "This match is no longer assigned to this scoring account."
        }
    }
}

nonisolated enum ScoringLease: Equatable {
    case owned(ScoringOwnedLease)
    case readOnly(ScoringReadOnlyReason)
    case unclaimed
}

nonisolated struct ScoringSessionView: Equatable {
    let state: ScoringMatchState
    let lease: ScoringLease
}

nonisolated struct ScoringLeaseRelease: Equatable {
    let released: Bool
}

nonisolated struct ScoringCommand: Equatable {
    let commandId: String
    let expectedVersion: Int
    let fencingToken: String
    let action: ScoringAction
}

nonisolated struct ScoringReceipt: Equatable {
    let commandId: String
    let acceptedVersion: Int
    let projectionVersion: Int
    let stateAfterCommand: ScoringMatchState
}

nonisolated struct ScoringUndoPreview: Equatable {
    let version: Int
    let targetSequence: Int
    let action: ScoringAction
    let restoredPhase: ScoringPhase
    let restoredScores: [ScoringRestoredScore]
    let restoredSuggestedPlayerId: String?
    let restoredTurn: ScoringTurn?
}

nonisolated struct ScoringRestoredScore: Identifiable, Equatable {
    var id: String { teamId }

    let teamId: String
    let score: Int
}

nonisolated struct ScoringHistoryEntry: Identifiable, Equatable {
    var id: String { occurrenceId ?? "sequence-\(sequence)" }

    let sequence: Int
    let action: ScoringAction
    let occurrenceId: String?
    let phase: ScoringPhase?
    let turn: ScoringTurn?
    let voided: Bool
}

nonisolated struct ScoringHistoryPage: Equatable {
    let version: Int
    let entries: [ScoringHistoryEntry]
    let nextCursor: String?
}

nonisolated struct ScoringHistoryState: Equatable {
    let entries: [ScoringHistoryEntry]
    let isLoading: Bool
    let hasLoaded: Bool
    let nextCursor: String?
    let errorMessage: String?

    static let idle = ScoringHistoryState(
        entries: [],
        isLoading: false,
        hasLoaded: false,
        nextCursor: nil,
        errorMessage: nil
    )

    var hasMore: Bool { nextCursor != nil }
}

nonisolated enum ScoringAssignmentListState: Equatable {
    case idle
    case loading
    case loaded([ScoringAssignment])
    case failed(message: String)

    var assignments: [ScoringAssignment] {
        guard case .loaded(let assignments) = self else {
            return []
        }
        return assignments
    }
}

nonisolated struct ScoringReadOnlyWorkspace: Equatable {
    let assignment: ScoringAssignment?
    let session: ScoringSessionView?
    let reason: ScoringReadOnlyReason
}

nonisolated enum ScoringWorkspaceState: Equatable {
    case unclaimed
    case claiming(ScoringAssignment)
    case owned(ScoringSessionView)
    case readOnly(ScoringReadOnlyWorkspace)
    case released

    var session: ScoringSessionView? {
        switch self {
        case .owned(let session):
            session
        case .readOnly(let context):
            context.session
        case .unclaimed, .claiming, .released:
            nil
        }
    }
}

nonisolated enum ScoringTransportState: Equatable {
    case idle
    case loading
    case ready
    case submitting
    case reconciling
    case finalized
}

nonisolated enum ScoringWorkspaceFailure: Error, Equatable {
    case authenticationRequired
    case assignmentRequired
    case writerConflict
    case networkUnavailable
    case serviceUnavailable
}

nonisolated enum ScoringCommandFailure: Error, Equatable {
    case staleState
    case writerConflict
    case actionUnavailable
    case tiedResult
    case networkUnavailable
    case serviceUnavailable
}

extension ScoringCommandFailure: LocalizedError {
    var errorDescription: String? {
        switch self {
        case .staleState:
            "The scorecard changed on the server. Review the current state before trying again."
        case .writerConflict:
            "This device no longer controls scoring for the match."
        case .actionUnavailable:
            "That action is not available in the current game state."
        case .tiedResult:
            "A tied match cannot be finalized. Enter overtime to continue."
        case .networkUnavailable:
            "The result is not yet confirmed. Reconnect to resolve it before scoring again."
        case .serviceUnavailable:
            "The scoring action could not be completed. Try again."
        }
    }
}

extension ScoringWorkspaceFailure: LocalizedError {
    var errorDescription: String? {
        switch self {
        case .authenticationRequired:
            "Your scoring session ended. Sign in again."
        case .assignmentRequired:
            "This match is not assigned to this scoring account."
        case .writerConflict:
            "Another scorer controls this match. Refresh to see its current status."
        case .networkUnavailable:
            "Live scoring requires an internet connection. Reconnect and try again."
        case .serviceUnavailable:
            "The live scoring service is unavailable. Try again."
        }
    }
}
