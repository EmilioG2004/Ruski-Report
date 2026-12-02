//
//  ScoringWorkspaceController.swift
//  Ruski Report
//

import Combine
import Foundation

@MainActor
final class ScoringWorkspaceController: ObservableObject {
    @Published private(set) var assignmentListState: ScoringAssignmentListState = .idle
    @Published private(set) var workspaceState: ScoringWorkspaceState = .unclaimed
    @Published private(set) var transportState: ScoringTransportState = .idle
    @Published private(set) var lastFailure: ScoringWorkspaceFailure?
    @Published private(set) var historyState: ScoringHistoryState = .idle
    @Published private(set) var undoPreview: ScoringUndoPreview?
    @Published private(set) var commandFailure: ScoringCommandFailure?

    private let repository: any ScoringRepository
    private let scorerSession: ScorerSessionStore
    private let heartbeatClock: any ScoringHeartbeatClock
    private let heartbeatInterval: Duration
    private let commandIDGenerator: any ScoringCommandIDGenerating
    private let logger: any AppLogger
    private var heartbeatTask: Task<Void, Never>?
    private var heartbeatInFlight = false
    private var isForeground = false
    private var operationInFlight: ActiveOperation?
    private var nextOperationToken = 0
    private var pendingCommand: ScoringCommand?
    private var historyVersion: Int?
    private var historyGeneration = 0

    private enum Operation: Equatable {
        case restore
        case claim
        case reconcile
        case release
        case command
        case receipt
        case undoPreview
    }

    private struct ActiveOperation: Equatable {
        let kind: Operation
        let token: Int
    }

    init(
        repository: any ScoringRepository,
        scorerSession: ScorerSessionStore,
        heartbeatClock: any ScoringHeartbeatClock = ContinuousScoringHeartbeatClock(),
        heartbeatInterval: Duration = .seconds(30),
        commandIDGenerator: any ScoringCommandIDGenerating = UUIDScoringCommandIDGenerator(),
        logger: any AppLogger = NoopAppLogger()
    ) {
        self.repository = repository
        self.scorerSession = scorerSession
        self.heartbeatClock = heartbeatClock
        self.heartbeatInterval = heartbeatInterval
        self.commandIDGenerator = commandIDGenerator
        self.logger = logger
    }

    func authenticationDidChange() async {
        guard scorerSession.current.isAuthenticated else {
            resetForSignedOut()
            return
        }
        await restoreWorkspace()
    }

    /// Discovers only server-authorized assignments, then resumes a lease the
    /// current authenticated device already owns. No session identifier or
    /// command state is restored from local storage.
    func restoreWorkspace() async {
        guard scorerSession.current.isAuthenticated else {
            resetForSignedOut()
            return
        }
        guard let operationToken = begin(.restore) else {
            return
        }
        defer { end(.restore, token: operationToken) }

        let previousWorkspace = workspaceState
        let previousAssignments = assignmentListState.assignments
        var latestAssignments = previousAssignments
        if previousAssignments.isEmpty {
            assignmentListState = .loading
        }
        transportState = workspaceState.session == nil ? .loading : .reconciling
        lastFailure = nil

        do {
            let assignments = try await repository.assignments()
            guard isActive(.restore, token: operationToken) else { return }
            latestAssignments = assignments
            assignmentListState = .loaded(assignments)

            if let existing = previousWorkspace.session,
               assignments.contains(where: {
                   $0.matchId == existing.state.matchId
               }) {
                let restored = try await repository.session(
                    sessionId: existing.state.sessionId
                )
                guard isActive(.restore, token: operationToken) else { return }
                apply(restored)
            } else if let owned = assignments.first(where: {
                $0.ownership == .ownedByThisSession
            }) {
                workspaceState = .claiming(owned)
                let view = try await repository.claim(matchId: owned.matchId)
                guard isActive(.restore, token: operationToken) else { return }
                apply(view)
            } else if case .owned = workspaceState {
                // Preserve the last authoritative match state while a later
                // explicit reconciliation establishes why it disappeared.
                transportState = .reconciling
            } else {
                workspaceState = .unclaimed
                transportState = .ready
                stopHeartbeat()
            }
        } catch {
            guard isActive(.restore, token: operationToken) else { return }
            let failure = ScoringWorkspaceErrorMapper.map(error)
            if case .claiming(let assignment) = workspaceState,
               failure == .writerConflict {
                workspaceState = .readOnly(
                    ScoringReadOnlyWorkspace(
                        assignment: assignment,
                        session: nil,
                        reason: .otherWriter
                    )
                )
            } else {
                workspaceState = previousWorkspace
            }
            await handle(
                error,
                preservingAssignments: latestAssignments,
                fallbackMessage: "Unable to load assigned matches."
            )
        }
    }

    func refreshAssignments() async {
        await restoreWorkspace()
    }

    func select(_ assignment: ScoringAssignment) async {
        guard scorerSession.current.isAuthenticated else {
            await invalidateAuthentication()
            return
        }
        // Selection is constrained to the most recent auth-scoped discovery;
        // arbitrary match identifiers never reach the private claim endpoint.
        guard let authorized = assignmentListState.assignments.first(where: {
            $0.matchId == assignment.matchId
        }) else {
            lastFailure = .assignmentRequired
            workspaceState = .readOnly(
                ScoringReadOnlyWorkspace(
                    assignment: nil,
                    session: nil,
                    reason: .assignmentUnavailable
                )
            )
            return
        }
        guard let operationToken = begin(.claim) else {
            return
        }
        resetScorecardState()
        workspaceState = .claiming(authorized)
        transportState = .loading
        lastFailure = nil
        defer { end(.claim, token: operationToken) }

        do {
            let view = try await repository.claim(matchId: authorized.matchId)
            guard isActive(.claim, token: operationToken) else { return }
            apply(view)
        } catch {
            guard isActive(.claim, token: operationToken) else { return }
            let failure = ScoringWorkspaceErrorMapper.map(error)
            if failure == .writerConflict {
                workspaceState = .readOnly(
                    ScoringReadOnlyWorkspace(
                        assignment: authorized,
                        session: nil,
                        reason: .otherWriter
                    )
                )
                transportState = .ready
            }
            await handle(
                error,
                preservingAssignments: assignmentListState.assignments,
                fallbackMessage: "Unable to claim this match."
            )
        }
    }

    func reconcileSession() async {
        guard let sessionId = workspaceState.session?.state.sessionId,
              scorerSession.current.isAuthenticated,
              let operationToken = begin(.reconcile) else {
            return
        }
        transportState = .reconciling
        defer { end(.reconcile, token: operationToken) }

        do {
            let reconciled = try await repository.session(sessionId: sessionId)
            guard isActive(.reconcile, token: operationToken) else { return }
            apply(reconciled)
        } catch {
            guard isActive(.reconcile, token: operationToken) else { return }
            await handle(
                error,
                preservingAssignments: assignmentListState.assignments,
                fallbackMessage: "Unable to reconnect to the scoring session."
            )
        }
    }

    func setForeground(_ foreground: Bool) async {
        isForeground = foreground
        guard foreground else {
            stopHeartbeat()
            return
        }
        // A lease can expire or be administratively replaced while the app is
        // suspended. Always re-read it before foreground scoring resumes.
        if workspaceState.session != nil {
            await reconcileSession()
        }
        startHeartbeatIfNeeded()
    }

    func release() async {
        guard case .owned(let view) = workspaceState,
              case .owned(let lease) = view.lease else {
            workspaceState = .released
            transportState = .ready
            stopHeartbeat()
            return
        }
        guard let operationToken = begin(.release) else {
            return
        }
        stopHeartbeat()
        transportState = .loading
        lastFailure = nil
        defer { end(.release, token: operationToken) }

        do {
            let result = try await repository.release(
                sessionId: view.state.sessionId,
                fencingToken: lease.fencingToken
            )
            guard isActive(.release, token: operationToken) else { return }
            guard result.released else {
                markReleaseUnconfirmed(view)
                return
            }
            markAssignmentAvailable(matchId: view.state.matchId)
            workspaceState = .released
            transportState = .ready
        } catch {
            guard isActive(.release, token: operationToken) else { return }
            if ScoringWorkspaceErrorMapper.map(error) != .authenticationRequired {
                markReleaseUnconfirmed(view)
            }
            await handle(
                error,
                preservingAssignments: assignmentListState.assignments,
                fallbackMessage: "Unable to confirm release of this match."
            )
        }
    }

    /// Attempts to relinquish a writer lease before revoking the scoring
    /// identity. Failure never prevents local credential cleanup.
    func signOut() async {
        await prepareForSignOut()
        do {
            try await scorerSession.signOut()
        } catch {
            logger.log(
                .warning,
                "Unable to finish scoring sign out",
                metadata: ["operation": "scoring_workspace_sign_out"]
            )
        }
        resetForSignedOut()
    }

    func prepareForSignOut() async {
        stopHeartbeat()
        guard operationInFlight == nil,
              case .owned(let view) = workspaceState,
              case .owned(let lease) = view.lease else {
            return
        }
        guard let operationToken = begin(.release) else { return }
        defer { end(.release, token: operationToken) }
        await withTaskGroup(of: Void.self) { group in
            group.addTask { [repository] in
                _ = try? await repository.release(
                    sessionId: view.state.sessionId,
                    fencingToken: lease.fencingToken
                )
            }
            group.addTask {
                try? await Task.sleep(for: .seconds(2))
            }
            _ = await group.next()
            // URLSession cancellation aborts an outstanding release. The
            // scorer credential is cleared after this bounded best effort.
            group.cancelAll()
        }
    }

    var hasPendingCommand: Bool { pendingCommand != nil }

    func submit(_ action: ScoringAction) async {
        guard pendingCommand == nil,
              transportState == .ready,
              case .owned(let view) = workspaceState,
              case .owned(let lease) = view.lease,
              view.state.allowedActions.contains(action.kind),
              isValid(action, for: view.state),
              let operationToken = begin(.command) else {
            if pendingCommand == nil {
                commandFailure = .actionUnavailable
            }
            return
        }
        let command = ScoringCommand(
            commandId: commandIDGenerator.next(),
            expectedVersion: view.state.version,
            fencingToken: lease.fencingToken,
            action: action
        )
        pendingCommand = command
        undoPreview = nil
        commandFailure = nil
        transportState = .submitting
        defer { end(.command, token: operationToken) }

        do {
            let receipt = try await repository.submit(
                sessionId: view.state.sessionId,
                command: command
            )
            guard isActive(.command, token: operationToken) else { return }
            try accept(receipt, for: command)
        } catch {
            guard isActive(.command, token: operationToken) else { return }
            await handleCommandFailure(
                error,
                sessionId: view.state.sessionId,
                preservePendingOnAmbiguity: true
            )
        }
    }

    /// Resolves an ambiguous request by looking up its stable command ID. A
    /// missing receipt is retried with the exact same command, never a new ID.
    func retryPendingCommand() async {
        guard let command = pendingCommand,
              let session = workspaceState.session,
              let operationToken = begin(.receipt) else {
            if pendingCommand == nil {
                await reconcileSession()
            }
            return
        }
        transportState = .reconciling
        commandFailure = nil
        defer { end(.receipt, token: operationToken) }

        do {
            let receipt = try await repository.receipt(
                sessionId: session.state.sessionId,
                commandId: command.commandId
            )
            guard isActive(.receipt, token: operationToken) else { return }
            try accept(receipt, for: command)
        } catch where ScoringCommandErrorMapper.isReceiptNotFound(error) {
            guard isActive(.receipt, token: operationToken) else { return }
            do {
                let authoritative = try await repository.session(
                    sessionId: session.state.sessionId
                )
                guard isActive(.receipt, token: operationToken) else { return }
                guard authoritative.state.version == command.expectedVersion,
                      case .owned(let currentLease) = authoritative.lease,
                      currentLease.fencingToken == command.fencingToken else {
                    pendingCommand = nil
                    apply(authoritative)
                    commandFailure = authoritative.state.version ==
                        command.expectedVersion ? .writerConflict : .staleState
                    return
                }
                apply(authoritative)
                transportState = .submitting
                let receipt = try await repository.submit(
                    sessionId: session.state.sessionId,
                    command: command
                )
                guard isActive(.receipt, token: operationToken) else { return }
                try accept(receipt, for: command)
            } catch {
                guard isActive(.receipt, token: operationToken) else { return }
                await handleCommandFailure(
                    error,
                    sessionId: session.state.sessionId,
                    preservePendingOnAmbiguity: true
                )
            }
        } catch {
            guard isActive(.receipt, token: operationToken) else { return }
            await handleCommandFailure(
                error,
                sessionId: session.state.sessionId,
                preservePendingOnAmbiguity: true
            )
        }
    }

    func requestUndoPreview() async {
        guard undoPreview == nil,
              transportState == .ready,
              case .owned(let view) = workspaceState,
              view.state.allowedActions.contains(.undo),
              view.state.undoTargetSequence != nil,
              let operationToken = begin(.undoPreview) else {
            return
        }
        commandFailure = nil
        transportState = .loading
        defer {
            end(.undoPreview, token: operationToken)
            if transportState == .loading {
                transportState = .ready
            }
        }

        do {
            let preview = try await repository.undoPreview(
                sessionId: view.state.sessionId
            )
            guard isActive(.undoPreview, token: operationToken) else { return }
            guard preview.version == view.state.version,
                  preview.targetSequence == view.state.undoTargetSequence else {
                throw ScoringCommandFailure.staleState
            }
            undoPreview = preview
            transportState = .ready
        } catch {
            guard isActive(.undoPreview, token: operationToken) else { return }
            if ScoringWorkspaceErrorMapper.map(error) == .authenticationRequired {
                await invalidateAuthentication()
                return
            }
            commandFailure = error as? ScoringCommandFailure ??
                ScoringCommandErrorMapper.map(error)
            if commandFailure == .networkUnavailable {
                transportState = .reconciling
            }
        }
    }

    func confirmUndo() async {
        guard let preview = undoPreview,
              preview.version == workspaceState.session?.state.version else {
            undoPreview = nil
            commandFailure = .staleState
            return
        }
        undoPreview = nil
        await submit(.undo(targetSequence: preview.targetSequence))
    }

    func cancelUndo() {
        undoPreview = nil
    }

    func loadMoreHistory() async {
        guard let session = workspaceState.session,
              !historyState.isLoading,
              !historyState.hasLoaded || historyState.hasMore else {
            return
        }
        let requestedSessionId = session.state.sessionId
        let requestedStateVersion = session.state.version
        let generation = historyGeneration
        let existing = historyState.entries
        let cursor = historyState.hasLoaded ? historyState.nextCursor : nil
        historyState = ScoringHistoryState(
            entries: existing,
            isLoading: true,
            hasLoaded: historyState.hasLoaded,
            nextCursor: historyState.nextCursor,
            errorMessage: nil
        )

        do {
            let page = try await repository.history(
                sessionId: requestedSessionId,
                cursor: cursor
            )
            guard generation == historyGeneration,
                  workspaceState.session?.state.sessionId == requestedSessionId,
                  workspaceState.session?.state.version ==
                    requestedStateVersion else {
                return
            }
            if let historyVersion, historyVersion != page.version {
                throw ScoringCommandFailure.staleState
            }
            if historyVersion == nil, page.version != requestedStateVersion {
                throw ScoringCommandFailure.staleState
            }
            historyVersion = page.version
            let knownSequences = Set(existing.map(\.sequence))
            let additions = page.entries.filter {
                !knownSequences.contains($0.sequence)
            }
            historyState = ScoringHistoryState(
                entries: existing + additions,
                isLoading: false,
                hasLoaded: true,
                nextCursor: page.nextCursor,
                errorMessage: nil
            )
            if pendingCommand == nil,
               transportState == .reconciling,
               case .owned = workspaceState {
                transportState = .ready
            }
        } catch {
            guard generation == historyGeneration,
                  workspaceState.session?.state.sessionId == requestedSessionId,
                  workspaceState.session?.state.version ==
                    requestedStateVersion else {
                return
            }
            if ScoringWorkspaceErrorMapper.map(error) == .authenticationRequired {
                await invalidateAuthentication()
                return
            }
            let failure = error as? ScoringCommandFailure ??
                ScoringCommandErrorMapper.map(error)
            historyState = ScoringHistoryState(
                entries: existing,
                isLoading: false,
                hasLoaded: historyState.hasLoaded,
                nextCursor: cursor,
                errorMessage: failure.errorDescription
            )
            if failure == .networkUnavailable, pendingCommand == nil {
                transportState = .reconciling
            }
        }
    }

    private func sendHeartbeat() async {
        guard isForeground,
              case .owned(let view) = workspaceState,
              case .owned(let ownedLease) = view.lease,
              !heartbeatInFlight else {
            return
        }
        heartbeatInFlight = true
        let sessionId = view.state.sessionId
        let fencingToken = ownedLease.fencingToken
        defer { heartbeatInFlight = false }

        do {
            let lease = try await repository.heartbeat(
                sessionId: sessionId,
                fencingToken: fencingToken
            )
            guard case .owned(let current) = workspaceState,
                  current.state.sessionId == sessionId,
                  case .owned(let currentLease) = current.lease,
                  currentLease.fencingToken == fencingToken else {
                return
            }
            // Heartbeats renew only the lease; always merge into the latest
            // score state instead of replaying the pre-request checkpoint.
            applyHeartbeatLease(lease, to: current)
        } catch {
            let failure = ScoringWorkspaceErrorMapper.map(error)
            if failure == .writerConflict {
                stopHeartbeat()
                do {
                    // The heartbeat conflict alone cannot distinguish an
                    // expired lease, admin takeover, final match, or another
                    // scorer. Resolve the authoritative reason before UI.
                    let commandTransport = transportState
                    apply(
                        try await repository.session(
                            sessionId: sessionId
                        )
                    )
                    if pendingCommand != nil,
                       commandTransport == .submitting ||
                        commandTransport == .reconciling {
                        transportState = commandTransport
                    }
                    return
                } catch {
                    await handle(
                        error,
                        preservingAssignments: assignmentListState.assignments,
                        fallbackMessage: "Unable to reconnect to the scoring session."
                    )
                    return
                }
            }
            await handle(
                error,
                preservingAssignments: assignmentListState.assignments,
                fallbackMessage: "Unable to renew the scoring lease."
            )
        }
    }

    private func accept(
        _ receipt: ScoringReceipt,
        for command: ScoringCommand
    ) throws {
        guard receipt.commandId == command.commandId,
              receipt.acceptedVersion == receipt.stateAfterCommand.version,
              receipt.acceptedVersion > command.expectedVersion,
              receipt.projectionVersion ==
                receipt.stateAfterCommand.projectionVersion,
              receipt.stateAfterCommand.sessionId ==
                workspaceState.session?.state.sessionId else {
            throw ScoringCommandFailure.serviceUnavailable
        }
        pendingCommand = nil
        commandFailure = nil
        undoPreview = nil
        resetHistory()

        if receipt.stateAfterCommand.status == .final {
            let finalView = ScoringSessionView(
                state: receipt.stateAfterCommand,
                lease: .readOnly(.final)
            )
            workspaceState = .readOnly(
                readOnlyContext(session: finalView, reason: .final)
            )
            transportState = .finalized
            stopHeartbeat()
        } else {
            guard let latestLease = workspaceState.session?.lease else {
                throw ScoringCommandFailure.serviceUnavailable
            }
            let updated = ScoringSessionView(
                state: receipt.stateAfterCommand,
                lease: latestLease
            )
            switch latestLease {
            case .owned:
                workspaceState = .owned(updated)
                transportState = .ready
            case .readOnly(let reason):
                workspaceState = .readOnly(
                    readOnlyContext(session: updated, reason: reason)
                )
                transportState = .ready
            case .unclaimed:
                workspaceState = .released
                transportState = .ready
            }
        }
    }

    private func handleCommandFailure(
        _ error: Error,
        sessionId: String,
        preservePendingOnAmbiguity: Bool
    ) async {
        guard scorerSession.current.isAuthenticated,
              workspaceState.session?.state.sessionId == sessionId else {
            return
        }
        if ScoringWorkspaceErrorMapper.map(error) == .authenticationRequired {
            pendingCommand = nil
            await invalidateAuthentication()
            return
        }
        let failure = error as? ScoringCommandFailure ??
            ScoringCommandErrorMapper.map(error)
        commandFailure = failure

        if preservePendingOnAmbiguity,
           (failure == .networkUnavailable || failure == .serviceUnavailable) {
            transportState = .reconciling
            return
        }

        pendingCommand = nil
        switch failure {
        case .writerConflict, .staleState:
            transportState = .reconciling
            do {
                apply(try await repository.session(sessionId: sessionId))
                commandFailure = failure
            } catch {
                await handle(
                    error,
                    preservingAssignments: assignmentListState.assignments,
                    fallbackMessage: "Unable to reconcile the scorecard."
                )
            }
        case .actionUnavailable, .tiedResult:
            transportState = .ready
        case .networkUnavailable, .serviceUnavailable:
            transportState = .reconciling
        }
    }

    private func isValid(
        _ action: ScoringAction,
        for state: ScoringMatchState
    ) -> Bool {
        let teamIds = Set(state.participants.all.map(\.id))
        let playerIds = Set(
            state.participants.all.flatMap { $0.players.map(\.id) }
        )
        switch action {
        case .start, .finalize:
            return true
        case .beginNormal(let teamId),
             .enterRedemption(let teamId),
             .beginOvertime(let teamId):
            return teamIds.contains(teamId)
        case .shot(let playerId, _), .vom(let playerId):
            return playerIds.contains(playerId)
        case .undo(let targetSequence):
            return targetSequence > 0 &&
                targetSequence == state.undoTargetSequence
        }
    }

    private func apply(_ view: ScoringSessionView) {
        let previousVersion = workspaceState.session?.state.version
        if previousVersion != nil, previousVersion != view.state.version {
            resetHistory()
            undoPreview = nil
        } else if undoPreview?.version != view.state.version {
            undoPreview = nil
        }
        lastFailure = nil
        switch view.lease {
        case .owned:
            if view.state.status == .final {
                let finalView = ScoringSessionView(
                    state: view.state,
                    lease: .readOnly(.final)
                )
                workspaceState = .readOnly(
                    readOnlyContext(session: finalView, reason: .final)
                )
                transportState = .finalized
                stopHeartbeat()
                return
            }
            workspaceState = .owned(view)
            transportState = .ready
            startHeartbeatIfNeeded()
        case .readOnly(let reason):
            workspaceState = .readOnly(
                readOnlyContext(session: view, reason: reason)
            )
            transportState = reason == .final ? .finalized : .ready
            stopHeartbeat()
        case .unclaimed:
            workspaceState = .unclaimed
            transportState = .ready
            stopHeartbeat()
        }
    }

    private func applyHeartbeatLease(
        _ lease: ScoringLease,
        to previous: ScoringSessionView
    ) {
        let commandTransport = transportState
        let updated = ScoringSessionView(state: previous.state, lease: lease)
        switch lease {
        case .owned:
            workspaceState = .owned(updated)
            if pendingCommand != nil,
               commandTransport == .submitting ||
                commandTransport == .reconciling {
                transportState = commandTransport
            } else {
                transportState = .ready
            }
            lastFailure = nil
        case .readOnly(let reason):
            workspaceState = .readOnly(
                readOnlyContext(session: updated, reason: reason)
            )
            transportState = reason == .final ? .finalized : .ready
            stopHeartbeat()
        case .unclaimed:
            workspaceState = .released
            transportState = .ready
            stopHeartbeat()
        }
    }

    private func readOnlyContext(
        session: ScoringSessionView,
        reason: ScoringReadOnlyReason
    ) -> ScoringReadOnlyWorkspace {
        ScoringReadOnlyWorkspace(
            assignment: assignmentListState.assignments.first {
                $0.matchId == session.state.matchId
            },
            session: session,
            reason: reason
        )
    }

    private func startHeartbeatIfNeeded() {
        guard isForeground,
              heartbeatTask == nil,
              case .owned = workspaceState else {
            return
        }
        let clock = heartbeatClock
        let interval = heartbeatInterval
        heartbeatTask = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    try await clock.sleep(for: interval)
                } catch {
                    return
                }
                guard !Task.isCancelled, let self else {
                    return
                }
                await self.sendHeartbeat()
            }
        }
    }

    private func stopHeartbeat() {
        heartbeatTask?.cancel()
        heartbeatTask = nil
    }

    private func markReleaseUnconfirmed(_ view: ScoringSessionView) {
        let readOnlyView = ScoringSessionView(
            state: view.state,
            lease: .readOnly(.releaseUnconfirmed)
        )
        workspaceState = .readOnly(
            readOnlyContext(
                session: readOnlyView,
                reason: .releaseUnconfirmed
            )
        )
        transportState = .reconciling
        stopHeartbeat()
    }

    private func markAssignmentAvailable(matchId: String) {
        guard case .loaded(let assignments) = assignmentListState else {
            return
        }
        assignmentListState = .loaded(
            assignments.map { assignment in
                guard assignment.matchId == matchId else {
                    return assignment
                }
                return ScoringAssignment(
                    tournamentId: assignment.tournamentId,
                    tournamentName: assignment.tournamentName,
                    matchId: assignment.matchId,
                    participants: assignment.participants,
                    status: assignment.status,
                    phase: assignment.phase,
                    ownership: .available
                )
            }
        )
    }

    private func handle(
        _ error: Error,
        preservingAssignments assignments: [ScoringAssignment],
        fallbackMessage: String
    ) async {
        let failure = ScoringWorkspaceErrorMapper.map(error)
        lastFailure = failure
        if failure == .authenticationRequired {
            await invalidateAuthentication()
            return
        }
        if !assignments.isEmpty {
            assignmentListState = .loaded(assignments)
        } else if workspaceState.session == nil {
            assignmentListState = .failed(message: fallbackMessage)
        }
        // Keep the most recent server state visible, but command controls are
        // disabled until a successful foreground reconciliation.
        switch failure {
        case .networkUnavailable, .serviceUnavailable:
            transportState = .reconciling
        case .authenticationRequired, .assignmentRequired, .writerConflict:
            transportState = .ready
        }
        logger.log(
            .warning,
            "Live scoring operation failed",
            metadata: ["operation": "scoring_workspace"]
        )
    }

    private func invalidateAuthentication() async {
        await scorerSession.invalidateSession()
        resetForSignedOut()
        lastFailure = .authenticationRequired
    }

    private func resetForSignedOut() {
        stopHeartbeat()
        operationInFlight = nil
        heartbeatInFlight = false
        assignmentListState = .idle
        workspaceState = .unclaimed
        transportState = .idle
        lastFailure = nil
        resetScorecardState()
    }

    private func resetScorecardState() {
        pendingCommand = nil
        resetHistory()
        undoPreview = nil
        commandFailure = nil
    }

    private func resetHistory() {
        historyGeneration += 1
        historyState = .idle
        historyVersion = nil
    }

    private func begin(_ operation: Operation) -> Int? {
        guard operationInFlight == nil else {
            return nil
        }
        nextOperationToken += 1
        let token = nextOperationToken
        operationInFlight = ActiveOperation(kind: operation, token: token)
        return token
    }

    private func isActive(_ operation: Operation, token: Int) -> Bool {
        operationInFlight == ActiveOperation(kind: operation, token: token)
    }

    private func end(_ operation: Operation, token: Int) {
        guard isActive(operation, token: token) else {
            return
        }
        operationInFlight = nil
    }
}
