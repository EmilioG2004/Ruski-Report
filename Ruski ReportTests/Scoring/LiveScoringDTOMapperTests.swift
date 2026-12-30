import Foundation
import Testing
@testable import Ruski_Report

struct LiveScoringDTOMapperTests {
    @Test func decodesExactAssignmentAndSessionWireShapes() throws {
        let decoder = JSONDecoder()
        let assignmentData = try #require(assignmentJSON.data(using: .utf8))
        let sessionData = try #require(sessionJSON.data(using: .utf8))

        let assignment = try LiveScoringMapper.assignment(
            decoder.decode(ScoringAssignmentDTO.self, from: assignmentData)
        )
        let session = try LiveScoringMapper.session(
            decoder.decode(ScoringSessionViewDTO.self, from: sessionData)
        )

        #expect(assignment.matchId == LiveScoringTestFixtures.matchId)
        #expect(assignment.participants.first.displayName == "North")
        #expect(assignment.phase == ScoringPhase(kind: .normal, overtimeRound: 0))
        #expect(assignment.ownership == .ownedByThisSession)
        #expect(session.state.version == 7)
        #expect(session.state.allowedActions == [.shot, .undo, .finalize])
        #expect(session.lease == .owned(
            ScoringOwnedLease(
                fencingToken: "42",
                expiresAt: "2026-11-27T18:00:00.000Z"
            )
        ))
    }

    @Test func mapsAllExplicitReadOnlyLeaseReasons() throws {
        for (wire, expected) in [
            ("expired", ScoringReadOnlyReason.expired),
            ("other_writer", .otherWriter),
            ("administrator_takeover", .administratorTakeover),
            ("final", .final)
        ] {
            let mapped = try LiveScoringMapper.lease(
                LiveScoringTestFixtures.readOnlyLeaseDTO(reason: wire)
            )
            #expect(mapped == .readOnly(expected))
        }
    }

    @Test func rejectsMalformedParticipantAndPhaseContracts() {
        let oneParticipant = ScoringAssignmentDTO(
            tournamentId: LiveScoringTestFixtures.tournamentId,
            tournamentName: "Fall Tournament",
            matchId: LiveScoringTestFixtures.matchId,
            participants: [LiveScoringTestFixtures.participantDTOs[0]],
            status: "scheduled",
            phase: nil,
            ownership: "available"
        )
        var wrongPhase = LiveScoringTestFixtures.assignmentDTO()
        wrongPhase = ScoringAssignmentDTO(
            tournamentId: wrongPhase.tournamentId,
            tournamentName: wrongPhase.tournamentName,
            matchId: wrongPhase.matchId,
            participants: wrongPhase.participants,
            status: wrongPhase.status,
            phase: ScoringPhaseDTO(kind: "normal", overtimeRound: 2),
            ownership: wrongPhase.ownership
        )

        #expect(throws: ScoringMappingError.self) {
            try LiveScoringMapper.assignment(oneParticipant)
        }
        #expect(throws: ScoringMappingError.self) {
            try LiveScoringMapper.assignment(wrongPhase)
        }
    }

    @Test func mapsEveryCommandActionWithoutExtraWireFields() throws {
        let actions: [ScoringAction] = [
            .start,
            .beginNormal(teamId: LiveScoringTestFixtures.firstTeamId),
            .shot(
                playerId: "50000000-0000-0000-0000-000000000001",
                outcome: .make
            ),
            .shot(
                playerId: "50000000-0000-0000-0000-000000000001",
                outcome: .miss(classification: nil)
            ),
            .shot(
                playerId: "50000000-0000-0000-0000-000000000001",
                outcome: .miss(classification: .splashOut)
            ),
            .vom(playerId: "50000000-0000-0000-0000-000000000001"),
            .enterRedemption(teamId: LiveScoringTestFixtures.secondTeamId),
            .beginOvertime(teamId: LiveScoringTestFixtures.firstTeamId),
            .undo(targetSequence: 9),
            .finalize
        ]

        for action in actions {
            let dto = LiveScoringMapper.actionDTO(action)
            #expect(try LiveScoringMapper.action(dto) == action)
        }

        let splash = LiveScoringMapper.actionDTO(actions[4])
        let encoded = try JSONEncoder().encode(splash)
        let object = try #require(
            JSONSerialization.jsonObject(with: encoded) as? [String: Any]
        )
        #expect(Set(object.keys) == [
            "kind", "playerId", "outcome", "classification"
        ])
        #expect(object["classification"] as? String == "splash_out")
    }

    @Test func mapsUndoPreviewAndCursorHistory() throws {
        let undo = try LiveScoringMapper.undoPreview(
            ScoringUndoPreviewDTO(
                version: 7,
                targetSequence: 6,
                action: LiveScoringTestFixtures.actionDTO(
                    kind: "shot",
                    playerId: "50000000-0000-0000-0000-000000000001",
                    outcome: "make"
                ),
                restoredPhase: ScoringPhaseDTO(
                    kind: "redemption",
                    overtimeRound: 1
                ),
                restoredScores: [
                    ScoringRestoredScoreDTO(
                        teamId: LiveScoringTestFixtures.firstTeamId,
                        score: 5
                    ),
                    ScoringRestoredScoreDTO(
                        teamId: LiveScoringTestFixtures.secondTeamId,
                        score: 4
                    )
                ],
                restoredSuggestedPlayerId:
                    "50000000-0000-0000-0000-000000000002",
                restoredTurn: ScoringTurnDTO(
                    turnNumber: 3,
                    teamTurnOrder: 1,
                    shotInTeamTurn: 1
                )
            )
        )
        let history = try LiveScoringMapper.historyPage(
            ScoringHistoryPageDTO(
                version: 7,
                entries: [
                    ScoringHistoryEntryDTO(
                        sequence: 6,
                        action: LiveScoringTestFixtures.actionDTO(
                            kind: "shot",
                            playerId:
                                "50000000-0000-0000-0000-000000000001",
                            outcome: "make"
                        ),
                        occurrenceId:
                            "80000000-0000-0000-0000-000000000001",
                        phase: ScoringPhaseDTO(
                            kind: "redemption",
                            overtimeRound: 1
                        ),
                        turn: nil,
                        voided: false
                    )
                ],
                nextCursor: "opaque.cursor"
            )
        )

        #expect(undo.version == 7)
        #expect(undo.restoredPhase == ScoringPhase(
            kind: .redemption,
            overtimeRound: 1
        ))
        #expect(history.entries.map(\.sequence) == [6])
        #expect(history.nextCursor == "opaque.cursor")
    }
}

private let assignmentJSON = #"""
{
  "tournamentId":"10000000-0000-0000-0000-000000000001",
  "tournamentName":"Fall Tournament",
  "matchId":"20000000-0000-0000-0000-000000000001",
  "participants":[
    {"side":1,"teamId":"40000000-0000-0000-0000-000000000001","displayName":"North","score":5,"players":[]},
    {"side":2,"teamId":"40000000-0000-0000-0000-000000000002","displayName":"South","score":4,"players":[]}
  ],
  "status":"in_progress",
  "phase":{"kind":"normal","overtimeRound":0},
  "ownership":"owned_by_this_session"
}
"""#

private let sessionJSON = #"""
{
  "state":{
    "tournamentId":"10000000-0000-0000-0000-000000000001",
    "matchId":"20000000-0000-0000-0000-000000000001",
    "sessionId":"30000000-0000-0000-0000-000000000001",
    "version":7,
    "projectionVersion":11,
    "participants":[
      {"side":1,"teamId":"40000000-0000-0000-0000-000000000001","displayName":"North","score":5,"players":[]},
      {"side":2,"teamId":"40000000-0000-0000-0000-000000000002","displayName":"South","score":4,"players":[]}
    ],
    "status":"in_progress",
    "scoreAvailability":"partial",
    "phase":{"kind":"normal","overtimeRound":0},
    "turn":{"turnNumber":3,"teamTurnOrder":1,"shotInTeamTurn":2},
    "suggestedPlayerId":null,
    "undoTargetSequence":6,
    "allowedActions":["shot","undo","finalize"]
  },
  "lease":{"kind":"owned","fencingToken":"42","expiresAt":"2026-11-27T18:00:00.000Z"}
}
"""#
