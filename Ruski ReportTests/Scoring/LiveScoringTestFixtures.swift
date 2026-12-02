@testable import Ruski_Report

enum LiveScoringTestFixtures {
    static let tournamentId = "10000000-0000-0000-0000-000000000001"
    static let matchId = "20000000-0000-0000-0000-000000000001"
    static let sessionId = "30000000-0000-0000-0000-000000000001"
    static let firstTeamId = "40000000-0000-0000-0000-000000000001"
    static let secondTeamId = "40000000-0000-0000-0000-000000000002"

    static var participantDTOs: [ScoringParticipantDTO] {
        [
            ScoringParticipantDTO(
                side: 1,
                teamId: firstTeamId,
                displayName: "North",
                score: 5,
                players: [
                    ScoringPlayerDTO(
                        playerId: "50000000-0000-0000-0000-000000000001",
                        displayName: "Player One",
                        rosterMembershipId: "60000000-0000-0000-0000-000000000001",
                        rosterSlot: 1
                    )
                ]
            ),
            ScoringParticipantDTO(
                side: 2,
                teamId: secondTeamId,
                displayName: "South",
                score: 4,
                players: [
                    ScoringPlayerDTO(
                        playerId: "50000000-0000-0000-0000-000000000002",
                        displayName: "Player Two",
                        rosterMembershipId: "60000000-0000-0000-0000-000000000002",
                        rosterSlot: 1
                    )
                ]
            )
        ]
    }

    static func assignmentDTO(
        ownership: String = "available"
    ) -> ScoringAssignmentDTO {
        ScoringAssignmentDTO(
            tournamentId: tournamentId,
            tournamentName: "Fall Tournament",
            matchId: matchId,
            participants: participantDTOs,
            status: "in_progress",
            phase: ScoringPhaseDTO(kind: "normal", overtimeRound: 0),
            ownership: ownership
        )
    }

    static func stateDTO(
        status: String = "in_progress",
        scoreAvailability: String = "partial",
        version: Int = 7,
        projectionVersion: Int = 11
    ) -> ScoringMatchStateDTO {
        ScoringMatchStateDTO(
            tournamentId: tournamentId,
            matchId: matchId,
            sessionId: sessionId,
            version: version,
            projectionVersion: projectionVersion,
            participants: participantDTOs,
            status: status,
            scoreAvailability: scoreAvailability,
            phase: ScoringPhaseDTO(kind: "normal", overtimeRound: 0),
            turn: ScoringTurnDTO(
                turnNumber: 3,
                teamTurnOrder: 1,
                shotInTeamTurn: 2
            ),
            suggestedPlayerId: "50000000-0000-0000-0000-000000000001",
            undoTargetSequence: 6,
            allowedActions: ["shot", "vom", "undo", "finalize"]
        )
    }

    static func sessionDTO(
        lease: ScoringLeaseDTO = ownedLeaseDTO
    ) -> ScoringSessionViewDTO {
        ScoringSessionViewDTO(state: stateDTO(), lease: lease)
    }

    static var ownedLeaseDTO: ScoringLeaseDTO {
        ScoringLeaseDTO(
            kind: "owned",
            fencingToken: "42",
            expiresAt: "2026-11-27T18:00:00.000Z",
            reason: nil
        )
    }

    static func actionDTO(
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

    static func receiptDTO(
        commandId: String = "70000000-0000-0000-0000-000000000001",
        version: Int = 8,
        status: String = "in_progress",
        scoreAvailability: String = "partial"
    ) -> ScoringReceiptDTO {
        ScoringReceiptDTO(
            commandId: commandId,
            acceptedVersion: version,
            projectionVersion: 12,
            stateAfterCommand: stateDTO(
                status: status,
                scoreAvailability: scoreAvailability,
                version: version,
                projectionVersion: 12
            )
        )
    }

    static func readOnlyLeaseDTO(reason: String) -> ScoringLeaseDTO {
        ScoringLeaseDTO(
            kind: "read_only",
            fencingToken: nil,
            expiresAt: nil,
            reason: reason
        )
    }

    static var assignment: ScoringAssignment {
        try! LiveScoringMapper.assignment(assignmentDTO())
    }

    static var ownedSession: ScoringSessionView {
        try! LiveScoringMapper.session(sessionDTO())
    }
}
