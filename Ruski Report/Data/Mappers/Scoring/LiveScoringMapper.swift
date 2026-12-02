//
//  LiveScoringMapper.swift
//  Ruski Report
//

import Foundation

nonisolated enum LiveScoringMapper {
    static func assignment(
        _ dto: ScoringAssignmentDTO
    ) throws -> ScoringAssignment {
        guard let status = ScoringMatchStatus(rawValue: dto.status),
              status != .final,
              let ownership = ScoringAssignmentOwnership(
                rawValue: dto.ownership
              ) else {
            throw ScoringMappingError.invalidAssignment
        }
        return ScoringAssignment(
            tournamentId: try stableId(dto.tournamentId),
            tournamentName: dto.tournamentName,
            matchId: try stableId(dto.matchId),
            participants: try participants(dto.participants),
            status: status,
            phase: try dto.phase.map(phase),
            ownership: ownership
        )
    }

    static func session(
        _ dto: ScoringSessionViewDTO
    ) throws -> ScoringSessionView {
        ScoringSessionView(
            state: try state(dto.state),
            lease: try lease(dto.lease)
        )
    }

    static func lease(_ dto: ScoringLeaseDTO) throws -> ScoringLease {
        switch dto.kind {
        case "owned":
            guard let fencingToken = dto.fencingToken,
                  let expiresAt = dto.expiresAt,
                  isFencingToken(fencingToken) else {
                throw ScoringMappingError.invalidLease
            }
            return .owned(
                ScoringOwnedLease(
                    fencingToken: fencingToken,
                    expiresAt: expiresAt
                )
            )
        case "read_only":
            guard let rawReason = dto.reason,
                  let reason = ScoringReadOnlyReason(rawValue: rawReason),
                  reason != .releaseUnconfirmed,
                  reason != .assignmentUnavailable else {
                throw ScoringMappingError.invalidLease
            }
            return .readOnly(reason)
        case "unclaimed":
            return .unclaimed
        default:
            throw ScoringMappingError.invalidLease
        }
    }

    static func leaseRelease(
        _ dto: ScoringLeaseReleaseDTO
    ) -> ScoringLeaseRelease {
        ScoringLeaseRelease(released: dto.released)
    }

    static func command(_ command: ScoringCommand) -> ScoringCommandDTO {
        ScoringCommandDTO(
            commandId: command.commandId,
            expectedVersion: command.expectedVersion,
            fencingToken: command.fencingToken,
            action: actionDTO(command.action)
        )
    }

    static func receipt(_ dto: ScoringReceiptDTO) throws -> ScoringReceipt {
        guard dto.acceptedVersion >= 0, dto.projectionVersion >= 0 else {
            throw ScoringMappingError.invalidState
        }
        return ScoringReceipt(
            commandId: try stableId(dto.commandId),
            acceptedVersion: dto.acceptedVersion,
            projectionVersion: dto.projectionVersion,
            stateAfterCommand: try state(dto.stateAfterCommand)
        )
    }

    static func undoPreview(
        _ dto: ScoringUndoPreviewDTO
    ) throws -> ScoringUndoPreview {
        guard dto.version >= 0, dto.targetSequence > 0 else {
            throw ScoringMappingError.invalidState
        }
        let scores = try dto.restoredScores.map { restored in
            guard restored.score >= 0 else {
                throw ScoringMappingError.invalidState
            }
            return ScoringRestoredScore(
                teamId: try stableId(restored.teamId),
                score: restored.score
            )
        }
        guard Set(scores.map(\.teamId)).count == scores.count else {
            throw ScoringMappingError.invalidState
        }
        return ScoringUndoPreview(
            version: dto.version,
            targetSequence: dto.targetSequence,
            action: try action(dto.action),
            restoredPhase: try phase(dto.restoredPhase),
            restoredScores: scores,
            restoredSuggestedPlayerId: try dto.restoredSuggestedPlayerId.map(
                stableId
            ),
            restoredTurn: try dto.restoredTurn.map(turn)
        )
    }

    static func historyPage(
        _ dto: ScoringHistoryPageDTO
    ) throws -> ScoringHistoryPage {
        guard dto.version >= 0 else {
            throw ScoringMappingError.invalidState
        }
        let entries = try dto.entries.map { entry in
            guard entry.sequence > 0 else {
                throw ScoringMappingError.invalidState
            }
            return ScoringHistoryEntry(
                sequence: entry.sequence,
                action: try action(entry.action),
                occurrenceId: try entry.occurrenceId.map(stableId),
                phase: try entry.phase.map(phase),
                turn: try entry.turn.map(turn),
                voided: entry.voided
            )
        }
        guard Set(entries.map(\.sequence)).count == entries.count else {
            throw ScoringMappingError.invalidState
        }
        return ScoringHistoryPage(
            version: dto.version,
            entries: entries,
            nextCursor: dto.nextCursor
        )
    }

    static func actionDTO(_ action: ScoringAction) -> ScoringActionDTO {
        switch action {
        case .start:
            return actionDTO(kind: "start")
        case .beginNormal(let teamId):
            return actionDTO(kind: "begin_normal", teamId: teamId)
        case .shot(let playerId, let outcome):
            switch outcome {
            case .make:
                return actionDTO(
                    kind: "shot",
                    playerId: playerId,
                    outcome: "make"
                )
            case .miss(let classification):
                return actionDTO(
                    kind: "shot",
                    playerId: playerId,
                    outcome: "miss",
                    classification: classification?.rawValue
                )
            }
        case .vom(let playerId):
            return actionDTO(kind: "vom", playerId: playerId)
        case .enterRedemption(let teamId):
            return actionDTO(kind: "enter_redemption", teamId: teamId)
        case .beginOvertime(let teamId):
            return actionDTO(kind: "begin_overtime", teamId: teamId)
        case .undo(let targetSequence):
            return actionDTO(kind: "undo", targetSequence: targetSequence)
        case .finalize:
            return actionDTO(kind: "finalize")
        }
    }

    static func action(_ dto: ScoringActionDTO) throws -> ScoringAction {
        switch dto.kind {
        case "start":
            guard hasNoPayload(dto) else { throw ScoringMappingError.invalidAction }
            return .start
        case "begin_normal", "enter_redemption", "begin_overtime":
            guard let teamId = dto.teamId,
                  dto.playerId == nil,
                  dto.outcome == nil,
                  dto.classification == nil,
                  dto.targetSequence == nil else {
                throw ScoringMappingError.invalidAction
            }
            let id = try stableId(teamId)
            switch dto.kind {
            case "begin_normal":
                return .beginNormal(teamId: id)
            case "enter_redemption":
                return .enterRedemption(teamId: id)
            default:
                return .beginOvertime(teamId: id)
            }
        case "shot":
            guard dto.teamId == nil,
                  let playerId = dto.playerId,
                  let outcome = dto.outcome,
                  dto.targetSequence == nil else {
                throw ScoringMappingError.invalidAction
            }
            let stablePlayerId = try stableId(playerId)
            if outcome == "make" {
                guard dto.classification == nil else {
                    throw ScoringMappingError.invalidAction
                }
                return .shot(playerId: stablePlayerId, outcome: .make)
            }
            guard outcome == "miss" else {
                throw ScoringMappingError.invalidAction
            }
            let classification: ScoringMissClassification?
            if let raw = dto.classification {
                guard let mapped = ScoringMissClassification(rawValue: raw) else {
                    throw ScoringMappingError.invalidAction
                }
                classification = mapped
            } else {
                classification = nil
            }
            return .shot(
                playerId: stablePlayerId,
                outcome: .miss(classification: classification)
            )
        case "vom":
            guard dto.teamId == nil,
                  let playerId = dto.playerId,
                  dto.outcome == nil,
                  dto.classification == nil,
                  dto.targetSequence == nil else {
                throw ScoringMappingError.invalidAction
            }
            return .vom(playerId: try stableId(playerId))
        case "undo":
            guard dto.teamId == nil,
                  dto.playerId == nil,
                  dto.outcome == nil,
                  dto.classification == nil,
                  let target = dto.targetSequence,
                  target > 0 else {
                throw ScoringMappingError.invalidAction
            }
            return .undo(targetSequence: target)
        case "finalize":
            guard hasNoPayload(dto) else { throw ScoringMappingError.invalidAction }
            return .finalize
        default:
            throw ScoringMappingError.invalidAction
        }
    }

    static func state(
        _ dto: ScoringMatchStateDTO
    ) throws -> ScoringMatchState {
        guard dto.version >= 0,
              dto.projectionVersion >= 0,
              let status = ScoringMatchStatus(rawValue: dto.status),
              let scoreAvailability = ScoringScoreAvailability(
                rawValue: dto.scoreAvailability
              ) else {
            throw ScoringMappingError.invalidState
        }
        let mappedPhase = try dto.phase.map(phase)
        guard isValidStateCombination(
            status: status,
            scoreAvailability: scoreAvailability,
            phase: mappedPhase
        ) else {
            throw ScoringMappingError.invalidState
        }
        let allowedActions = try dto.allowedActions.map { rawValue in
            guard let action = ScoringActionKind(rawValue: rawValue) else {
                throw ScoringMappingError.invalidState
            }
            return action
        }
        return ScoringMatchState(
            tournamentId: try stableId(dto.tournamentId),
            matchId: try stableId(dto.matchId),
            sessionId: try stableId(dto.sessionId),
            version: dto.version,
            projectionVersion: dto.projectionVersion,
            participants: try participants(dto.participants),
            status: status,
            scoreAvailability: scoreAvailability,
            phase: mappedPhase,
            turn: try dto.turn.map(turn),
            suggestedPlayerId: try dto.suggestedPlayerId.map(stableId),
            undoTargetSequence: dto.undoTargetSequence,
            allowedActions: allowedActions
        )
    }

    static func phase(_ dto: ScoringPhaseDTO) throws -> ScoringPhase {
        guard let kind = ScoringPhaseKind(rawValue: dto.kind),
              dto.overtimeRound >= 0 else {
            throw ScoringMappingError.invalidPhase
        }
        switch kind {
        case .guyToGuy, .normal:
            guard dto.overtimeRound == 0 else {
                throw ScoringMappingError.invalidPhase
            }
        case .redemption, .overtime:
            break
        }
        return ScoringPhase(kind: kind, overtimeRound: dto.overtimeRound)
    }

    private static func participants(
        _ dtos: [ScoringParticipantDTO]
    ) throws -> ScoringParticipants {
        guard dtos.count == 2 else {
            throw ScoringMappingError.invalidParticipants
        }
        let mapped = try dtos.map(participant)
        guard mapped[0].side == 1,
              mapped[1].side == 2,
              mapped[0].id != mapped[1].id else {
            throw ScoringMappingError.invalidParticipants
        }
        return ScoringParticipants(first: mapped[0], second: mapped[1])
    }

    private static func participant(
        _ dto: ScoringParticipantDTO
    ) throws -> ScoringParticipant {
        guard (1...2).contains(dto.side),
              dto.score.map({ $0 >= 0 }) ?? true else {
            throw ScoringMappingError.invalidParticipants
        }
        return ScoringParticipant(
            side: dto.side,
            id: try stableId(dto.teamId),
            displayName: dto.displayName,
            score: dto.score,
            players: try dto.players.map { player in
                guard player.rosterSlot > 0 else {
                    throw ScoringMappingError.invalidParticipants
                }
                return ScoringPlayer(
                    id: try stableId(player.playerId),
                    displayName: player.displayName,
                    rosterMembershipId: try stableId(
                        player.rosterMembershipId
                    ),
                    rosterSlot: player.rosterSlot
                )
            }
        )
    }

    static func turn(_ dto: ScoringTurnDTO) throws -> ScoringTurn {
        guard dto.turnNumber > 0,
              dto.teamTurnOrder > 0,
              dto.shotInTeamTurn > 0 else {
            throw ScoringMappingError.invalidState
        }
        return ScoringTurn(
            turnNumber: dto.turnNumber,
            teamTurnOrder: dto.teamTurnOrder,
            shotInTeamTurn: dto.shotInTeamTurn
        )
    }

    private static func stableId(_ value: String) throws -> String {
        guard UUID(uuidString: value) != nil else {
            throw ScoringMappingError.invalidIdentifier
        }
        return value.lowercased()
    }

    private static func isFencingToken(_ value: String) -> Bool {
        guard !value.isEmpty,
              value.count <= 19,
              value.first != "0",
              value.allSatisfy(\.isNumber),
              let token = UInt64(value) else {
            return false
        }
        return token <= UInt64(Int64.max)
    }

    private static func isValidStateCombination(
        status: ScoringMatchStatus,
        scoreAvailability: ScoringScoreAvailability,
        phase: ScoringPhase?
    ) -> Bool {
        switch status {
        case .scheduled:
            return scoreAvailability == .notStarted && phase == nil
        case .inProgress:
            return scoreAvailability == .partial && phase != nil
        case .final:
            return scoreAvailability == .complete && phase != nil
        }
    }

    private static func actionDTO(
        kind: String,
        teamId: String? = nil,
        playerId: String? = nil,
        outcome: String? = nil,
        classification: String? = nil,
        targetSequence: Int? = nil
    ) -> ScoringActionDTO {
        ScoringActionDTO(
            kind: kind,
            teamId: teamId,
            playerId: playerId,
            outcome: outcome,
            classification: classification,
            targetSequence: targetSequence
        )
    }

    private static func hasNoPayload(_ dto: ScoringActionDTO) -> Bool {
        dto.teamId == nil &&
            dto.playerId == nil &&
            dto.outcome == nil &&
            dto.classification == nil &&
            dto.targetSequence == nil
    }
}

nonisolated enum ScoringMappingError: Error, Equatable {
    case invalidIdentifier
    case invalidAssignment
    case invalidParticipants
    case invalidPhase
    case invalidState
    case invalidLease
    case invalidAction
}

nonisolated enum ScoringWorkspaceErrorMapper {
    static func map(_ error: Error) -> ScoringWorkspaceFailure {
        if let failure = error as? ScoringWorkspaceFailure {
            return failure
        }
        guard let appError = error as? AppError else {
            return .serviceUnavailable
        }
        switch appError {
        case .networkUnavailable:
            return .networkUnavailable
        case .badStatus(let code, _):
            switch code {
            case 401:
                return .authenticationRequired
            case 403:
                return .assignmentRequired
            case 409:
                return .writerConflict
            default:
                return .serviceUnavailable
            }
        case .backend(let code, _, let details):
            let codes = Set([code] + details.compactMap(\.code))
            if codes.contains("SCORER_AUTH_REQUIRED") ||
                code == "UNAUTHORIZED" {
                return .authenticationRequired
            }
            if codes.contains("SCORER_ASSIGNMENT_REQUIRED") ||
                code == "FORBIDDEN" {
                return .assignmentRequired
            }
            if codes.contains("SCORING_WRITER_CONFLICT") {
                return .writerConflict
            }
            return .serviceUnavailable
        case .invalidURL, .badResponse, .encodingFailed, .decodingFailed,
             .secureStorage, .unsupported:
            return .serviceUnavailable
        }
    }
}

nonisolated enum ScoringCommandErrorMapper {
    static func map(_ error: Error) -> ScoringCommandFailure {
        guard let appError = error as? AppError else {
            return .serviceUnavailable
        }
        switch appError {
        case .networkUnavailable:
            return .networkUnavailable
        case .backend(_, _, let details):
            let codes = Set(details.compactMap(\.code))
            if codes.contains("SCORING_VERSION_STALE") {
                return .staleState
            }
            if codes.contains("SCORING_WRITER_CONFLICT") {
                return .writerConflict
            }
            if codes.contains("SCORING_ACTION_UNAVAILABLE") {
                return .actionUnavailable
            }
            if codes.contains("SCORING_RESULT_TIED") {
                return .tiedResult
            }
            return .serviceUnavailable
        case .badStatus(let code, _):
            if code == 409 { return .staleState }
            return .serviceUnavailable
        case .invalidURL, .badResponse, .encodingFailed, .decodingFailed,
             .secureStorage, .unsupported:
            return .serviceUnavailable
        }
    }

    static func isReceiptNotFound(_ error: Error) -> Bool {
        guard let appError = error as? AppError else { return false }
        switch appError {
        case .badStatus(let code, _):
            return code == 404
        case .backend(let code, _, let details):
            return code == "NOT_FOUND" ||
                details.contains { $0.code == "SCORING_RECEIPT_NOT_FOUND" }
        default:
            return false
        }
    }
}
