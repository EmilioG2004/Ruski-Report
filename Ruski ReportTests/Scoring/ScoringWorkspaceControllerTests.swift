import Testing
@testable import Ruski_Report

@MainActor
struct ScoringWorkspaceControllerTests {
    @Test func restoresOnlyTheServerOwnedAssignedMatch() async {
        let repository = StubScoringRepository(
            assignments: [assignment(ownership: .ownedByThisSession)]
        )
        let controller = makeController(repository: repository)

        await controller.restoreWorkspace()

        #expect(repository.claimedMatchIds == [LiveScoringTestFixtures.matchId])
        #expect(controller.workspaceState == .owned(
            LiveScoringTestFixtures.ownedSession
        ))
        #expect(controller.transportState == .ready)
    }

    @Test func neverClaimsAnUnassignedDirectRoute() async {
        let repository = StubScoringRepository(assignments: [assignment()])
        let controller = makeController(repository: repository)
        await controller.restoreWorkspace()
        let unassigned = ScoringAssignment(
            tournamentId: LiveScoringTestFixtures.tournamentId,
            tournamentName: "Other",
            matchId: "20000000-0000-0000-0000-000000000099",
            participants: LiveScoringTestFixtures.assignment.participants,
            status: .scheduled,
            phase: nil,
            ownership: .available
        )

        await controller.select(unassigned)

        #expect(repository.claimedMatchIds.isEmpty)
        #expect(controller.lastFailure == .assignmentRequired)
        guard case .readOnly(let context) = controller.workspaceState else {
            Issue.record("Expected an unavailable read-only workspace.")
            return
        }
        #expect(context.reason == .assignmentUnavailable)
    }

    @Test func busyAssignmentAsksServerForCurrentAuthoritativeLease() async {
        let busy = assignment(ownership: .busy)
        let repository = StubScoringRepository(assignments: [busy])
        repository.claimResult = .success(
            readOnlySession(reason: .otherWriter)
        )
        let controller = makeController(repository: repository)
        await controller.restoreWorkspace()

        await controller.select(busy)

        #expect(repository.claimedMatchIds == [busy.matchId])
        guard case .readOnly(let context) = controller.workspaceState else {
            Issue.record("Expected a read-only workspace.")
            return
        }
        #expect(context.reason == .otherWriter)
        #expect(context.session?.state.matchId == busy.matchId)
    }

    @Test func heartbeatRunsOnlyInForegroundAndStopsAfterRelease() async {
        let repository = StubScoringRepository(
            assignments: [assignment(ownership: .ownedByThisSession)]
        )
        let controller = makeController(
            repository: repository,
            heartbeatClock: OneTickHeartbeatClock()
        )
        await controller.restoreWorkspace()

        await controller.setForeground(true)
        for _ in 0..<20 where repository.heartbeatCount == 0 {
            await Task.yield()
        }
        #expect(repository.heartbeatCount == 1)

        await controller.release()
        let countAfterRelease = repository.heartbeatCount
        for _ in 0..<5 { await Task.yield() }
        #expect(repository.heartbeatCount == countAfterRelease)
        #expect(repository.releaseCount == 1)
        #expect(controller.workspaceState == .released)
    }

    @Test func transientReconnectPreservesLastServerStateAndDisablesWriting() async {
        let repository = StubScoringRepository(
            assignments: [assignment(ownership: .ownedByThisSession)]
        )
        let controller = makeController(repository: repository)
        await controller.restoreWorkspace()
        repository.sessionResult = .failure(
            AppError.networkUnavailable("private transport detail")
        )

        await controller.reconcileSession()

        #expect(controller.workspaceState == .owned(
            LiveScoringTestFixtures.ownedSession
        ))
        #expect(controller.transportState == .reconciling)
        #expect(controller.lastFailure == .networkUnavailable)

        repository.sessionResult = .success(
            readOnlySession(reason: .administratorTakeover)
        )
        await controller.reconcileSession()
        guard case .readOnly(let context) = controller.workspaceState else {
            Issue.record("Expected administrator takeover to become read-only.")
            return
        }
        #expect(context.reason == .administratorTakeover)
    }

    @Test func assignmentFailureDoesNotInvalidateAValidScorerIdentity() async {
        let repository = StubScoringRepository(assignments: [])
        repository.assignmentsError = AppError.networkUnavailable("offline")
        let session = signedInSessionStore()
        let controller = ScoringWorkspaceController(
            repository: repository,
            scorerSession: session
        )

        await controller.restoreWorkspace()

        #expect(session.current.isAuthenticated)
        #expect(controller.lastFailure == .networkUnavailable)
        #expect(controller.assignmentListState == .failed(
            message: "Unable to load assigned matches."
        ))
    }

    @Test func ambiguousCommandPreservesStateThenRetriesSameIDAfterRecheck() async {
        let commandId = "70000000-0000-0000-0000-000000000001"
        let repository = StubScoringRepository(
            assignments: [assignment(ownership: .ownedByThisSession)]
        )
        repository.submitResults = [
            .failure(AppError.networkUnavailable("connection reset")),
            .success(receipt(commandId: commandId, version: 8))
        ]
        repository.receiptResult = .failure(receiptNotFound())
        let controller = makeController(
            repository: repository,
            commandIDGenerator: FixedCommandIDGenerator(id: commandId)
        )
        await controller.restoreWorkspace()
        let originalState = controller.workspaceState

        await controller.submit(
            .shot(
                playerId: "50000000-0000-0000-0000-000000000001",
                outcome: .make
            )
        )

        #expect(controller.workspaceState == originalState)
        #expect(controller.transportState == .reconciling)
        #expect(controller.hasPendingCommand)
        #expect(repository.submittedCommands.count == 1)

        await controller.retryPendingCommand()

        #expect(repository.submittedCommands.count == 2)
        #expect(repository.submittedCommands[0] == repository.submittedCommands[1])
        #expect(repository.sessionReadCount == 1)
        #expect(controller.workspaceState.session?.state.version == 8)
        #expect(controller.transportState == .ready)
        #expect(!controller.hasPendingCommand)
    }

    @Test func receipt404DoesNotRetryAfterAuthoritativeVersionChanged() async {
        let commandId = "70000000-0000-0000-0000-000000000001"
        let repository = StubScoringRepository(
            assignments: [assignment(ownership: .ownedByThisSession)]
        )
        repository.submitResults = [
            .failure(AppError.networkUnavailable("connection reset"))
        ]
        repository.receiptResult = .failure(receiptNotFound())
        repository.sessionResult = .success(
            session(version: 9, lease: LiveScoringTestFixtures.ownedSession.lease)
        )
        let controller = makeController(
            repository: repository,
            commandIDGenerator: FixedCommandIDGenerator(id: commandId)
        )
        await controller.restoreWorkspace()
        // The first restore consumes the configured session only through claim.
        repository.sessionResult = .success(
            session(version: 9, lease: LiveScoringTestFixtures.ownedSession.lease)
        )
        await controller.submit(
            .shot(
                playerId: "50000000-0000-0000-0000-000000000001",
                outcome: .make
            )
        )

        await controller.retryPendingCommand()

        #expect(repository.submittedCommands.count == 1)
        #expect(controller.workspaceState.session?.state.version == 9)
        #expect(controller.commandFailure == .staleState)
        #expect(!controller.hasPendingCommand)
    }

    @Test func undoUsesVersionMatchedPreviewAndAuthoritativeReceipt() async {
        let commandId = "70000000-0000-0000-0000-000000000001"
        let repository = StubScoringRepository(
            assignments: [assignment(ownership: .ownedByThisSession)]
        )
        repository.undoPreviewResult = .success(undoPreview())
        repository.submitResults = [
            .success(receipt(commandId: commandId, version: 8))
        ]
        repository.undoPreviewResult = .success(undoPreview())
        let controller = makeController(
            repository: repository,
            commandIDGenerator: FixedCommandIDGenerator(id: commandId)
        )
        await controller.restoreWorkspace()

        await controller.requestUndoPreview()
        #expect(controller.undoPreview?.targetSequence == 6)
        await controller.confirmUndo()

        #expect(repository.submittedCommands.first?.action == .undo(
            targetSequence: 6
        ))
        #expect(controller.workspaceState.session?.state.version == 8)
        #expect(controller.undoPreview == nil)
    }

    @Test func historyPaginatesWithoutAnArbitraryClientCap() async {
        let repository = StubScoringRepository(
            assignments: [assignment(ownership: .ownedByThisSession)]
        )
        repository.historyResults = [
            .success(
                ScoringHistoryPage(
                    version: 7,
                    entries: [historyEntry(sequence: 3)],
                    nextCursor: "page-two"
                )
            ),
            .success(
                ScoringHistoryPage(
                    version: 7,
                    entries: [
                        historyEntry(sequence: 2),
                        historyEntry(sequence: 1)
                    ],
                    nextCursor: nil
                )
            )
        ]
        let controller = makeController(repository: repository)
        await controller.restoreWorkspace()

        await controller.loadMoreHistory()
        await controller.loadMoreHistory()

        #expect(controller.historyState.entries.map(\.sequence) == [3, 2, 1])
        #expect(controller.historyState.hasLoaded)
        #expect(!controller.historyState.hasMore)
        #expect(repository.historyCursors == [nil, "page-two"])
    }

    @Test func finalReceiptDisablesFurtherMutationButKeepsFinalState() async {
        let commandId = "70000000-0000-0000-0000-000000000001"
        let repository = StubScoringRepository(
            assignments: [assignment(ownership: .ownedByThisSession)]
        )
        repository.submitResults = [
            .success(
                receipt(
                    commandId: commandId,
                    version: 8,
                    status: .final
                )
            )
        ]
        let controller = makeController(
            repository: repository,
            commandIDGenerator: FixedCommandIDGenerator(id: commandId)
        )
        await controller.restoreWorkspace()

        await controller.submit(.finalize)
        await controller.submit(.finalize)

        guard case .readOnly(let context) = controller.workspaceState else {
            Issue.record("Expected final read-only scorecard.")
            return
        }
        #expect(context.reason == .final)
        #expect(context.session?.state.status == .final)
        #expect(controller.transportState == .finalized)
        #expect(repository.submittedCommands.count == 1)
    }

    @Test func concurrentHeartbeatNeverReplaysAnOlderScoreCheckpoint() async {
        let commandId = "70000000-0000-0000-0000-000000000001"
        let repository = StubScoringRepository(
            assignments: [assignment(ownership: .ownedByThisSession)]
        )
        repository.heartbeatDelayYields = 100
        repository.submitResults = [
            .success(receipt(commandId: commandId, version: 8))
        ]
        let controller = makeController(
            repository: repository,
            heartbeatClock: OneTickHeartbeatClock(),
            commandIDGenerator: FixedCommandIDGenerator(id: commandId)
        )
        await controller.restoreWorkspace()
        await controller.setForeground(true)
        for _ in 0..<50 where repository.heartbeatCount == 0 {
            await Task.yield()
        }

        await controller.submit(
            .shot(
                playerId: "50000000-0000-0000-0000-000000000001",
                outcome: .make
            )
        )
        for _ in 0..<150 { await Task.yield() }

        #expect(repository.heartbeatCount == 1)
        #expect(controller.workspaceState.session?.state.version == 8)
    }

    @Test func staleHistoryCompletionIsDiscardedAfterACommand() async {
        let commandId = "70000000-0000-0000-0000-000000000001"
        let repository = StubScoringRepository(
            assignments: [assignment(ownership: .ownedByThisSession)]
        )
        repository.historyDelayYields = 100
        repository.historyResults = [
            .success(
                ScoringHistoryPage(
                    version: 7,
                    entries: [historyEntry(sequence: 7)],
                    nextCursor: nil
                )
            )
        ]
        repository.submitResults = [
            .success(receipt(commandId: commandId, version: 8))
        ]
        let controller = makeController(
            repository: repository,
            commandIDGenerator: FixedCommandIDGenerator(id: commandId)
        )
        await controller.restoreWorkspace()
        let historyTask = Task { await controller.loadMoreHistory() }
        for _ in 0..<50 where repository.historyCursors.isEmpty {
            await Task.yield()
        }

        await controller.submit(
            .shot(
                playerId: "50000000-0000-0000-0000-000000000001",
                outcome: .make
            )
        )
        await historyTask.value

        #expect(controller.workspaceState.session?.state.version == 8)
        #expect(controller.historyState == .idle)
    }

    private func makeController(
        repository: StubScoringRepository,
        heartbeatClock: any ScoringHeartbeatClock = NeverTickHeartbeatClock(),
        commandIDGenerator: any ScoringCommandIDGenerating =
            UUIDScoringCommandIDGenerator()
    ) -> ScoringWorkspaceController {
        ScoringWorkspaceController(
            repository: repository,
            scorerSession: signedInSessionStore(),
            heartbeatClock: heartbeatClock,
            heartbeatInterval: .seconds(30),
            commandIDGenerator: commandIDGenerator
        )
    }
}

@MainActor
private func signedInSessionStore() -> ScorerSessionStore {
    ScorerSessionStore(
        initialSession: .signedIn(
            ScorerSessionDetails(
                profile: ScorerProfile(
                    id: "scorer-1",
                    displayName: "Table One"
                ),
                expiresAt: "2026-11-27T18:00:00.000Z"
            )
        ),
        authentication: WorkspaceTestAuthenticationRepository(),
        credentials: InMemorySessionCredentialStore(token: "scorer-token")
    )
}

private func assignment(
    ownership: ScoringAssignmentOwnership = .available
) -> ScoringAssignment {
    let original = LiveScoringTestFixtures.assignment
    return ScoringAssignment(
        tournamentId: original.tournamentId,
        tournamentName: original.tournamentName,
        matchId: original.matchId,
        participants: original.participants,
        status: original.status,
        phase: original.phase,
        ownership: ownership
    )
}

private func readOnlySession(
    reason: ScoringReadOnlyReason
) -> ScoringSessionView {
    ScoringSessionView(
        state: LiveScoringTestFixtures.ownedSession.state,
        lease: .readOnly(reason)
    )
}

private func session(
    version: Int,
    lease: ScoringLease
) -> ScoringSessionView {
    let current = LiveScoringTestFixtures.ownedSession.state
    return ScoringSessionView(
        state: ScoringMatchState(
            tournamentId: current.tournamentId,
            matchId: current.matchId,
            sessionId: current.sessionId,
            version: version,
            projectionVersion: current.projectionVersion + version,
            participants: current.participants,
            status: current.status,
            scoreAvailability: current.scoreAvailability,
            phase: current.phase,
            turn: current.turn,
            suggestedPlayerId: current.suggestedPlayerId,
            undoTargetSequence: current.undoTargetSequence,
            allowedActions: current.allowedActions
        ),
        lease: lease
    )
}

private func receipt(
    commandId: String,
    version: Int,
    status: ScoringMatchStatus = .inProgress
) -> ScoringReceipt {
    let availability = status == .final ? "complete" : "partial"
    return try! LiveScoringMapper.receipt(
        LiveScoringTestFixtures.receiptDTO(
            commandId: commandId,
            version: version,
            status: status.rawValue,
            scoreAvailability: availability
        )
    )
}

private func historyEntry(sequence: Int) -> ScoringHistoryEntry {
    ScoringHistoryEntry(
        sequence: sequence,
        action: .start,
        occurrenceId: nil,
        phase: ScoringPhase(kind: .normal, overtimeRound: 0),
        turn: nil,
        voided: false
    )
}

private func undoPreview() -> ScoringUndoPreview {
    ScoringUndoPreview(
        version: 7,
        targetSequence: 6,
        action: .shot(
            playerId: "50000000-0000-0000-0000-000000000001",
            outcome: .make
        ),
        restoredPhase: ScoringPhase(kind: .normal, overtimeRound: 0),
        restoredScores: [
            ScoringRestoredScore(
                teamId: LiveScoringTestFixtures.firstTeamId,
                score: 4
            ),
            ScoringRestoredScore(
                teamId: LiveScoringTestFixtures.secondTeamId,
                score: 4
            )
        ],
        restoredSuggestedPlayerId:
            "50000000-0000-0000-0000-000000000001",
        restoredTurn: ScoringTurn(
            turnNumber: 3,
            teamTurnOrder: 1,
            shotInTeamTurn: 1
        )
    )
}

private func receiptNotFound() -> AppError {
    .backend(
        code: "NOT_FOUND",
        message: "Receipt unavailable",
        details: [
            AppErrorDetail(
                code: "SCORING_RECEIPT_NOT_FOUND",
                message: "Receipt unavailable",
                path: nil
            )
        ]
    )
}

nonisolated private final class StubScoringRepository: ScoringRepository {
    var assignedMatches: [ScoringAssignment]
    var assignmentsError: Error?
    var claimResult: Result<ScoringSessionView, Error>
    var sessionResult: Result<ScoringSessionView, Error>
    var heartbeatResult: Result<ScoringLease, Error>
    var releaseResult: Result<ScoringLeaseRelease, Error>
    var submitResults: [Result<ScoringReceipt, Error>] = []
    var receiptResult: Result<ScoringReceipt, Error> = .failure(
        AppError.unsupported("Not configured")
    )
    var historyResults: [Result<ScoringHistoryPage, Error>] = []
    var undoPreviewResult: Result<ScoringUndoPreview, Error> = .failure(
        AppError.unsupported("Not configured")
    )
    var heartbeatDelayYields = 0
    var historyDelayYields = 0

    private(set) var claimedMatchIds: [String] = []
    private(set) var heartbeatCount = 0
    private(set) var releaseCount = 0
    private(set) var sessionReadCount = 0
    private(set) var submittedCommands: [ScoringCommand] = []
    private(set) var historyCursors: [String?] = []

    init(assignments: [ScoringAssignment]) {
        assignedMatches = assignments
        claimResult = .success(LiveScoringTestFixtures.ownedSession)
        sessionResult = .success(LiveScoringTestFixtures.ownedSession)
        heartbeatResult = .success(LiveScoringTestFixtures.ownedSession.lease)
        releaseResult = .success(ScoringLeaseRelease(released: true))
    }

    func assignments() async throws -> [ScoringAssignment] {
        if let assignmentsError { throw assignmentsError }
        return assignedMatches
    }

    func claim(matchId: String) async throws -> ScoringSessionView {
        claimedMatchIds.append(matchId)
        return try claimResult.get()
    }

    func session(sessionId: String) async throws -> ScoringSessionView {
        sessionReadCount += 1
        return try sessionResult.get()
    }

    func heartbeat(
        sessionId: String,
        fencingToken: String
    ) async throws -> ScoringLease {
        heartbeatCount += 1
        for _ in 0..<heartbeatDelayYields { await Task.yield() }
        return try heartbeatResult.get()
    }

    func release(
        sessionId: String,
        fencingToken: String
    ) async throws -> ScoringLeaseRelease {
        releaseCount += 1
        return try releaseResult.get()
    }

    func submit(
        sessionId: String,
        command: ScoringCommand
    ) async throws -> ScoringReceipt {
        submittedCommands.append(command)
        guard !submitResults.isEmpty else {
            throw AppError.unsupported("No command result")
        }
        return try submitResults.removeFirst().get()
    }

    func receipt(
        sessionId: String,
        commandId: String
    ) async throws -> ScoringReceipt {
        try receiptResult.get()
    }

    func history(
        sessionId: String,
        cursor: String?
    ) async throws -> ScoringHistoryPage {
        historyCursors.append(cursor)
        for _ in 0..<historyDelayYields { await Task.yield() }
        if historyResults.isEmpty {
            return ScoringHistoryPage(
                version: LiveScoringTestFixtures.ownedSession.state.version,
                entries: [],
                nextCursor: nil
            )
        }
        return try historyResults.removeFirst().get()
    }

    func undoPreview(sessionId: String) async throws -> ScoringUndoPreview {
        try undoPreviewResult.get()
    }
}

nonisolated private struct FixedCommandIDGenerator:
    ScoringCommandIDGenerating {
    let id: String

    func next() -> String { id }
}

nonisolated private final class WorkspaceTestAuthenticationRepository:
    ScorerAuthenticationRepository {
    func activate(
        token: String,
        password: String
    ) async throws -> IssuedScorerSession {
        throw AppError.unsupported("Not used")
    }

    func login(
        loginName: String,
        password: String
    ) async throws -> IssuedScorerSession {
        throw AppError.unsupported("Not used")
    }

    func currentSession() async throws -> ScorerSessionDetails {
        throw AppError.unsupported("Not used")
    }

    func signOut() async throws {}
}

private actor OneTickHeartbeatClock: ScoringHeartbeatClock {
    private var delivered = false

    func sleep(for duration: Duration) async throws {
        if delivered {
            throw CancellationError()
        }
        delivered = true
    }
}

nonisolated private struct NeverTickHeartbeatClock: ScoringHeartbeatClock {
    func sleep(for duration: Duration) async throws {
        try await Task.sleep(for: .seconds(60))
    }
}
