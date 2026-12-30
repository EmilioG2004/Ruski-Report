import Testing
@testable import Ruski_Report

@MainActor
struct RemoteScoringRepositoryTests {
    @Test func usesOnlyVersionedPrivateScoringRoutes() async throws {
        let client = RecordingAPIClient()
        let sessionPath = "scoring/v1/sessions/\(LiveScoringTestFixtures.sessionId)"
        client.responses["scoring/v1/assignments"] = [
            LiveScoringTestFixtures.assignmentDTO()
        ]
        client.responses[
            "scoring/v1/matches/\(LiveScoringTestFixtures.matchId)/claim"
        ] = LiveScoringTestFixtures.sessionDTO()
        client.responses[sessionPath] = LiveScoringTestFixtures.sessionDTO()
        client.responses["\(sessionPath)/heartbeat"] =
            LiveScoringTestFixtures.ownedLeaseDTO
        client.responses["\(sessionPath)/release"] =
            ScoringLeaseReleaseDTO(released: true)
        let repository = RemoteScoringRepository(apiClient: client)

        _ = try await repository.assignments()
        _ = try await repository.claim(matchId: LiveScoringTestFixtures.matchId)
        _ = try await repository.session(sessionId: LiveScoringTestFixtures.sessionId)
        _ = try await repository.heartbeat(
            sessionId: LiveScoringTestFixtures.sessionId,
            fencingToken: "42"
        )
        _ = try await repository.release(
            sessionId: LiveScoringTestFixtures.sessionId,
            fencingToken: "42"
        )

        #expect(client.requestedPaths == [
            "scoring/v1/assignments",
            "scoring/v1/matches/\(LiveScoringTestFixtures.matchId)/claim",
            sessionPath,
            "\(sessionPath)/heartbeat",
            "\(sessionPath)/release"
        ])
        #expect(
            client.postedBodies[
                "scoring/v1/matches/\(LiveScoringTestFixtures.matchId)/claim"
            ] as? EmptyScoringRequestDTO == EmptyScoringRequestDTO()
        )
        #expect(
            client.postedBodies["\(sessionPath)/heartbeat"] as?
                ScoringLeaseRequestDTO ==
                ScoringLeaseRequestDTO(fencingToken: "42")
        )
        #expect(
            client.postedBodies["\(sessionPath)/release"] as?
                ScoringLeaseRequestDTO ==
                ScoringLeaseRequestDTO(fencingToken: "42")
        )
    }

    @Test func submitsStableCommandsAndReadsReceiptHistoryAndUndo() async throws {
        let client = RecordingAPIClient()
        let repository = RemoteScoringRepository(apiClient: client)
        let base = "scoring/v1/sessions/\(LiveScoringTestFixtures.sessionId)"
        let commandId = "70000000-0000-0000-0000-000000000001"
        client.responses["\(base)/commands"] =
            LiveScoringTestFixtures.receiptDTO(commandId: commandId)
        client.responses["\(base)/receipts/\(commandId)"] =
            LiveScoringTestFixtures.receiptDTO(commandId: commandId)
        client.responses["\(base)/history?cursor=opaque%20cursor"] =
            ScoringHistoryPageDTO(
                version: 8,
                entries: [],
                nextCursor: nil
            )
        client.responses["\(base)/undo-preview"] = ScoringUndoPreviewDTO(
            version: 8,
            targetSequence: 7,
            action: LiveScoringTestFixtures.actionDTO(kind: "start"),
            restoredPhase: ScoringPhaseDTO(kind: "normal", overtimeRound: 0),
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
            restoredSuggestedPlayerId: nil,
            restoredTurn: nil
        )
        let command = ScoringCommand(
            commandId: commandId,
            expectedVersion: 7,
            fencingToken: "42",
            action: .shot(
                playerId: "50000000-0000-0000-0000-000000000001",
                outcome: .miss(classification: .tri)
            )
        )

        _ = try await repository.submit(
            sessionId: LiveScoringTestFixtures.sessionId,
            command: command
        )
        _ = try await repository.receipt(
            sessionId: LiveScoringTestFixtures.sessionId,
            commandId: commandId
        )
        _ = try await repository.history(
            sessionId: LiveScoringTestFixtures.sessionId,
            cursor: "opaque cursor"
        )
        _ = try await repository.undoPreview(
            sessionId: LiveScoringTestFixtures.sessionId
        )

        #expect(client.requestedPaths == [
            "\(base)/commands",
            "\(base)/receipts/\(commandId)",
            "\(base)/history?cursor=opaque%20cursor",
            "\(base)/undo-preview"
        ])
        #expect(
            client.postedBodies["\(base)/commands"] as? ScoringCommandDTO ==
                LiveScoringMapper.command(command)
        )
    }
}
