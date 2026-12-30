//
//  PreviewScoringRepository.swift
//  Ruski Report
//

import Foundation

nonisolated enum PreviewScoringScenario {
    case resumableMatch
    case scoringNewMatch
}

/// A deterministic in-memory scoring server used by previews and UI tests.
/// The actor boundary deliberately serializes commands, leases, and receipt
/// replay in the same way the remote repository relies on PostgreSQL to do.
actor PreviewScoringRepository: ScoringRepository {
    private static let tournamentId = "20000000-0000-0000-0000-000000000001"
    private static let matchId = "30000000-0000-0000-0000-000000000001"
    private static let sessionId = "40000000-0000-0000-0000-000000000001"
    private static let firstTeamId = "10000000-0000-0000-0000-000000000001"
    private static let secondTeamId = "10000000-0000-0000-0000-000000000002"
    private static let firstPlayerId = "11000000-0000-0000-0000-000000000001"
    private static let secondPlayerId = "11000000-0000-0000-0000-000000000002"
    private static let thirdPlayerId = "11000000-0000-0000-0000-000000000003"
    private static let fourthPlayerId = "11000000-0000-0000-0000-000000000004"
    private static let leaseExpiration = "2099-01-01T00:00:00.000Z"
    private static let historyPageSize = 4

    private var storage: Storage

    init(scenario: PreviewScoringScenario = .resumableMatch) {
        storage = Self.makeStorage(scenario: scenario)
    }

    func assignments() async throws -> [ScoringAssignment] {
        guard storage.state.status != .final else {
            return []
        }
        return [Self.assignment(from: storage)]
    }

    func claim(matchId: String) async throws -> ScoringSessionView {
        guard matchId == Self.matchId,
              storage.state.status != .final else {
            throw ScoringWorkspaceFailure.assignmentRequired
        }

        if case .owned = storage.lease {
            return Self.sessionView(from: storage)
        }

        let fencingToken = String(storage.nextFencingToken)
        storage.nextFencingToken += 1
        storage.lease = .owned(
            ScoringOwnedLease(
                fencingToken: fencingToken,
                expiresAt: Self.leaseExpiration
            )
        )
        return Self.sessionView(from: storage)
    }

    func session(sessionId: String) async throws -> ScoringSessionView {
        try Self.requireSession(sessionId)
        return Self.sessionView(from: storage)
    }

    func heartbeat(
        sessionId: String,
        fencingToken: String
    ) async throws -> ScoringLease {
        try Self.requireSession(sessionId)
        guard case .owned(let lease) = storage.lease,
              lease.fencingToken == fencingToken else {
            throw ScoringWorkspaceFailure.writerConflict
        }
        let renewed = ScoringLease.owned(
            ScoringOwnedLease(
                fencingToken: lease.fencingToken,
                expiresAt: Self.leaseExpiration
            )
        )
        storage.lease = renewed
        return renewed
    }

    func release(
        sessionId: String,
        fencingToken: String
    ) async throws -> ScoringLeaseRelease {
        try Self.requireSession(sessionId)

        if storage.releasedFencingTokens.contains(fencingToken) {
            return ScoringLeaseRelease(released: true)
        }
        guard case .owned(let lease) = storage.lease,
              lease.fencingToken == fencingToken else {
            throw ScoringWorkspaceFailure.writerConflict
        }

        storage.releasedFencingTokens.insert(fencingToken)
        storage.lease = storage.state.status == .final
            ? .readOnly(.final)
            : .unclaimed
        return ScoringLeaseRelease(released: true)
    }

    func submit(
        sessionId: String,
        command: ScoringCommand
    ) async throws -> ScoringReceipt {
        try Self.requireSession(sessionId)

        if let persisted = storage.receipts[command.commandId] {
            guard persisted.command == command else {
                throw ScoringCommandFailure.actionUnavailable
            }
            return persisted.receipt
        }

        let receipt = try Self.accept(command, into: &storage)
        storage.receipts[command.commandId] = StoredReceipt(
            command: command,
            receipt: receipt
        )
        return receipt
    }

    func receipt(
        sessionId: String,
        commandId: String
    ) async throws -> ScoringReceipt {
        try Self.requireSession(sessionId)
        guard let persisted = storage.receipts[commandId] else {
            throw ScoringCommandFailure.serviceUnavailable
        }
        return persisted.receipt
    }

    func history(
        sessionId: String,
        cursor: String?
    ) async throws -> ScoringHistoryPage {
        try Self.requireSession(sessionId)
        let position = try Self.historyPosition(
            cursor,
            currentVersion: storage.state.version
        )
        let available = storage.history
            .filter {
                $0.sequence <= position.pinnedVersion &&
                    $0.sequence < position.beforeSequence
            }
            .sorted { $0.sequence > $1.sequence }
        let records = Array(available.prefix(Self.historyPageSize))
        let entries = records.map { record in
            ScoringHistoryEntry(
                sequence: record.sequence,
                action: record.action,
                occurrenceId: record.occurrenceId,
                phase: record.phase,
                turn: record.turn,
                voided: record.voidedAtSequence.map {
                    $0 <= position.pinnedVersion
                } ?? false
            )
        }
        let nextCursor: String?
        if available.count > records.count,
           let last = records.last {
            nextCursor = Self.historyCursor(
                pinnedVersion: position.pinnedVersion,
                beforeSequence: last.sequence
            )
        } else {
            nextCursor = nil
        }
        return ScoringHistoryPage(
            version: position.pinnedVersion,
            entries: entries,
            nextCursor: nextCursor
        )
    }

    func undoPreview(sessionId: String) async throws -> ScoringUndoPreview {
        try Self.requireSession(sessionId)
        guard case .owned = storage.lease,
              let targetSequence = storage.state.undoTargetSequence,
              let frame = storage.undoFrames[targetSequence],
              let restoredPhase = frame.restore.phase else {
            throw ScoringCommandFailure.actionUnavailable
        }
        return ScoringUndoPreview(
            version: storage.state.version,
            targetSequence: targetSequence,
            action: frame.action,
            restoredPhase: restoredPhase,
            restoredScores: Self.teams.map { team in
                ScoringRestoredScore(
                    teamId: team.id,
                    score: frame.restore.scores[team.id, default: 0]
                )
            },
            restoredSuggestedPlayerId: frame.restore.suggestedPlayerId,
            restoredTurn: frame.restore.turn
        )
    }
}

private extension PreviewScoringRepository {
    struct PreviewTeam {
        let side: Int
        let id: String
        let displayName: String
        let players: [ScoringPlayer]
    }

    struct MutableState {
        var version: Int
        var projectionVersion: Int
        var status: ScoringMatchStatus
        var scoreAvailability: ScoringScoreAvailability
        var phase: ScoringPhase?
        var hintTeamId: String?
        var turn: ScoringTurn?
        var turnTeamId: String?
        var turnPhaseKey: String?
        var lastTurnNumber: Int
        var suggestedPlayerId: String?
        var undoTargetSequence: Int?
        var scores: [String: Int]
        var attemptCount: Int
    }

    struct RestorableState {
        let phase: ScoringPhase?
        let hintTeamId: String?
        let turn: ScoringTurn?
        let turnTeamId: String?
        let turnPhaseKey: String?
        let lastTurnNumber: Int
        let suggestedPlayerId: String?
        let undoTargetSequence: Int?
        let scores: [String: Int]
        let attemptCount: Int

        init(_ state: MutableState) {
            phase = state.phase
            hintTeamId = state.hintTeamId
            turn = state.turn
            turnTeamId = state.turnTeamId
            turnPhaseKey = state.turnPhaseKey
            lastTurnNumber = state.lastTurnNumber
            suggestedPlayerId = state.suggestedPlayerId
            undoTargetSequence = state.undoTargetSequence
            scores = state.scores
            attemptCount = state.attemptCount
        }
    }

    struct UndoFrame {
        let action: ScoringAction
        let restore: RestorableState
    }

    struct HistoryRecord {
        let sequence: Int
        let action: ScoringAction
        let occurrenceId: String?
        let phase: ScoringPhase?
        let turn: ScoringTurn?
        var voidedAtSequence: Int?
    }

    struct StoredReceipt {
        let command: ScoringCommand
        let receipt: ScoringReceipt
    }

    struct Storage {
        var state: MutableState
        var lease: ScoringLease
        var nextFencingToken: Int
        var receipts: [String: StoredReceipt]
        var history: [HistoryRecord]
        var undoFrames: [Int: UndoFrame]
        var releasedFencingTokens: Set<String>
    }

    struct HistoryPosition {
        let pinnedVersion: Int
        let beforeSequence: Int
    }

    static var teams: [PreviewTeam] {
        [
            PreviewTeam(
                side: 1,
                id: firstTeamId,
                displayName: "North Table",
                players: [
                    ScoringPlayer(
                        id: firstPlayerId,
                        displayName: "Avery North",
                        rosterMembershipId: "12000000-0000-0000-0000-000000000001",
                        rosterSlot: 1
                    ),
                    ScoringPlayer(
                        id: secondPlayerId,
                        displayName: "Blake North",
                        rosterMembershipId: "12000000-0000-0000-0000-000000000002",
                        rosterSlot: 2
                    )
                ]
            ),
            PreviewTeam(
                side: 2,
                id: secondTeamId,
                displayName: "South Table",
                players: [
                    ScoringPlayer(
                        id: thirdPlayerId,
                        displayName: "Casey South",
                        rosterMembershipId: "12000000-0000-0000-0000-000000000003",
                        rosterSlot: 1
                    ),
                    ScoringPlayer(
                        id: fourthPlayerId,
                        displayName: "Drew South",
                        rosterMembershipId: "12000000-0000-0000-0000-000000000004",
                        rosterSlot: 2
                    )
                ]
            )
        ]
    }

    static func makeStorage(scenario: PreviewScoringScenario) -> Storage {
        let startsOwned = scenario == .resumableMatch
        var storage = Storage(
            state: MutableState(
                version: 0,
                projectionVersion: 5,
                status: .scheduled,
                scoreAvailability: .notStarted,
                phase: nil,
                hintTeamId: nil,
                turn: nil,
                turnTeamId: nil,
                turnPhaseKey: nil,
                lastTurnNumber: 0,
                suggestedPlayerId: nil,
                undoTargetSequence: nil,
                scores: [:],
                attemptCount: 0
            ),
            lease: startsOwned
                ? .owned(
                    ScoringOwnedLease(
                        fencingToken: "42",
                        expiresAt: leaseExpiration
                    )
                )
                : .unclaimed,
            nextFencingToken: startsOwned ? 43 : 42,
            receipts: [:],
            history: [],
            undoFrames: [:],
            releasedFencingTokens: []
        )

        guard startsOwned else {
            return storage
        }

        let actions: [ScoringAction] = [
            .start,
            .beginNormal(teamId: firstTeamId),
            .shot(playerId: firstPlayerId, outcome: .make),
            .shot(
                playerId: thirdPlayerId,
                outcome: .miss(classification: .tri)
            ),
            .shot(
                playerId: secondPlayerId,
                outcome: .miss(classification: .di)
            ),
            .shot(playerId: thirdPlayerId, outcome: .make),
            .shot(playerId: firstPlayerId, outcome: .make),
            .shot(
                playerId: secondPlayerId,
                outcome: .miss(classification: nil)
            ),
            .shot(playerId: firstPlayerId, outcome: .make)
        ]
        for (index, action) in actions.enumerated() {
            let command = ScoringCommand(
                commandId: commandId(index + 1),
                expectedVersion: index,
                fencingToken: "42",
                action: action
            )
            // These constants form the preview's checked-in server fixture.
            // A construction error is a programmer error, not runtime input.
            try! seed(command, into: &storage)
        }
        return storage
    }

    static func seed(
        _ command: ScoringCommand,
        into storage: inout Storage
    ) throws {
        let receipt = try accept(command, into: &storage)
        storage.receipts[command.commandId] = StoredReceipt(
            command: command,
            receipt: receipt
        )
    }

    static func accept(
        _ command: ScoringCommand,
        into storage: inout Storage
    ) throws -> ScoringReceipt {
        guard case .owned(let lease) = storage.lease,
              lease.fencingToken == command.fencingToken else {
            throw ScoringCommandFailure.writerConflict
        }
        guard command.expectedVersion == storage.state.version else {
            throw ScoringCommandFailure.staleState
        }

        let sequence = storage.state.version + 1
        let priorState = RestorableState(storage.state)
        var occurrenceId: String?
        var undoable = false

        switch command.action {
        case .start:
            guard storage.state.status == .scheduled else {
                throw ScoringCommandFailure.actionUnavailable
            }
            storage.state.status = .inProgress
            storage.state.scoreAvailability = .partial
            storage.state.phase = ScoringPhase(
                kind: .guyToGuy,
                overtimeRound: 0
            )
            storage.state.hintTeamId = nil
            storage.state.scores = Dictionary(
                uniqueKeysWithValues: teams.map { ($0.id, 0) }
            )
            occurrenceId = self.occurrenceId(sequence)

        case .beginNormal(let teamId):
            guard storage.state.phase?.kind == .guyToGuy,
                  let team = team(id: teamId) else {
                throw ScoringCommandFailure.actionUnavailable
            }
            storage.state.phase = ScoringPhase(
                kind: .normal,
                overtimeRound: 0
            )
            storage.state.hintTeamId = team.id
            resetTurn(in: &storage.state)
            storage.state.suggestedPlayerId = team.players.first?.id
            occurrenceId = self.occurrenceId(sequence)
            undoable = true

        case .shot(let playerId, let outcome):
            guard let phase = storage.state.phase,
                  phase.kind != .guyToGuy,
                  let selectedTeam = team(containing: playerId) else {
                throw ScoringCommandFailure.actionUnavailable
            }
            advanceTurn(
                team: selectedTeam,
                phase: phase,
                state: &storage.state
            )
            storage.state.scores[selectedTeam.id, default: 0] += score(
                for: outcome
            )
            storage.state.attemptCount += 1
            storage.state.suggestedPlayerId = suggestion(
                after: playerId,
                outcome: outcome,
                phase: phase,
                hintTeamId: storage.state.hintTeamId,
                currentSuggestion: storage.state.suggestedPlayerId
            )
            occurrenceId = self.occurrenceId(sequence)
            undoable = true

        case .vom(let playerId):
            guard let phase = storage.state.phase,
                  phase.kind != .guyToGuy,
                  team(containing: playerId) != nil else {
                throw ScoringCommandFailure.actionUnavailable
            }
            occurrenceId = self.occurrenceId(sequence)
            undoable = true

        case .enterRedemption(let teamId):
            guard let previous = storage.state.phase,
                  previous.kind == .normal || previous.kind == .overtime,
                  let selectedTeam = team(id: teamId) else {
                throw ScoringCommandFailure.actionUnavailable
            }
            storage.state.phase = ScoringPhase(
                kind: .redemption,
                overtimeRound: previous.overtimeRound
            )
            storage.state.hintTeamId = selectedTeam.id
            resetTurn(in: &storage.state)
            storage.state.suggestedPlayerId = selectedTeam.players.first?.id
            occurrenceId = self.occurrenceId(sequence)
            undoable = true

        case .beginOvertime(let teamId):
            guard let previous = storage.state.phase,
                  previous.kind == .redemption,
                  let selectedTeam = team(id: teamId) else {
                throw ScoringCommandFailure.actionUnavailable
            }
            storage.state.phase = ScoringPhase(
                kind: .overtime,
                overtimeRound: previous.overtimeRound + 1
            )
            storage.state.hintTeamId = selectedTeam.id
            resetTurn(in: &storage.state)
            storage.state.suggestedPlayerId = selectedTeam.players.first?.id
            occurrenceId = self.occurrenceId(sequence)
            undoable = true

        case .undo(let targetSequence):
            guard storage.state.undoTargetSequence == targetSequence,
                  let frame = storage.undoFrames[targetSequence] else {
                throw ScoringCommandFailure.actionUnavailable
            }
            restoreState(frame.restore, into: &storage.state)
            if let historyIndex = storage.history.firstIndex(where: {
                $0.sequence == targetSequence
            }) {
                storage.history[historyIndex].voidedAtSequence = sequence
            }

        case .finalize:
            guard storage.state.status == .inProgress,
                  storage.state.phase?.kind != .guyToGuy,
                  storage.state.attemptCount > 0 else {
                throw ScoringCommandFailure.actionUnavailable
            }
            guard leader(in: storage.state) != nil else {
                throw ScoringCommandFailure.tiedResult
            }
            storage.state.status = .final
            storage.state.scoreAvailability = .complete
            storage.state.suggestedPlayerId = nil
            storage.state.undoTargetSequence = nil
        }

        if undoable {
            storage.undoFrames[sequence] = UndoFrame(
                action: command.action,
                restore: priorState
            )
            storage.state.undoTargetSequence = sequence
        }
        storage.state.version = sequence
        storage.state.projectionVersion += 1
        storage.history.append(
            HistoryRecord(
                sequence: sequence,
                action: command.action,
                occurrenceId: occurrenceId,
                phase: storage.state.phase,
                turn: storage.state.turn,
                voidedAtSequence: nil
            )
        )

        let receipt = ScoringReceipt(
            commandId: command.commandId,
            acceptedVersion: sequence,
            projectionVersion: storage.state.projectionVersion,
            stateAfterCommand: matchState(from: storage.state)
        )
        if storage.state.status == .final {
            storage.releasedFencingTokens.insert(command.fencingToken)
            storage.lease = .readOnly(.final)
        }
        return receipt
    }

    static func assignment(from storage: Storage) -> ScoringAssignment {
        let ownership: ScoringAssignmentOwnership = switch storage.lease {
        case .owned:
            .ownedByThisSession
        case .readOnly(.otherWriter), .readOnly(.administratorTakeover):
            .busy
        case .readOnly, .unclaimed:
            .available
        }
        return ScoringAssignment(
            tournamentId: tournamentId,
            tournamentName: "Preview Tournament",
            matchId: matchId,
            participants: participants(from: storage.state),
            status: storage.state.status,
            phase: storage.state.phase,
            ownership: ownership
        )
    }

    static func sessionView(from storage: Storage) -> ScoringSessionView {
        ScoringSessionView(
            state: matchState(from: storage.state),
            lease: storage.lease
        )
    }

    static func matchState(from state: MutableState) -> ScoringMatchState {
        ScoringMatchState(
            tournamentId: tournamentId,
            matchId: matchId,
            sessionId: sessionId,
            version: state.version,
            projectionVersion: state.projectionVersion,
            participants: participants(from: state),
            status: state.status,
            scoreAvailability: state.scoreAvailability,
            phase: state.phase,
            turn: state.turn,
            suggestedPlayerId: state.suggestedPlayerId,
            undoTargetSequence: state.undoTargetSequence,
            allowedActions: allowedActions(for: state)
        )
    }

    static func participants(from state: MutableState) -> ScoringParticipants {
        let participants = teams.map { team in
            ScoringParticipant(
                side: team.side,
                id: team.id,
                displayName: team.displayName,
                score: state.status == .scheduled
                    ? nil
                    : state.scores[team.id, default: 0],
                players: team.players
            )
        }
        return ScoringParticipants(
            first: participants[0],
            second: participants[1]
        )
    }

    static func allowedActions(
        for state: MutableState
    ) -> [ScoringActionKind] {
        if state.status == .scheduled {
            return [.start]
        }
        if state.status == .final {
            return []
        }
        if state.phase?.kind == .guyToGuy {
            return [.beginNormal]
        }

        var actions: [ScoringActionKind] = [.shot, .vom]
        actions.append(
            state.phase?.kind == .redemption
                ? .beginOvertime
                : .enterRedemption
        )
        if state.undoTargetSequence != nil {
            actions.append(.undo)
        }
        if state.attemptCount > 0, leader(in: state) != nil {
            actions.append(.finalize)
        }
        return actions
    }

    static func advanceTurn(
        team: PreviewTeam,
        phase: ScoringPhase,
        state: inout MutableState
    ) {
        let phaseKey = "\(phase.kind.rawValue):\(phase.overtimeRound)"
        if state.turnTeamId == team.id,
           state.turnPhaseKey == phaseKey,
           let current = state.turn {
            state.turn = ScoringTurn(
                turnNumber: current.turnNumber,
                teamTurnOrder: current.teamTurnOrder,
                shotInTeamTurn: current.shotInTeamTurn + 1
            )
            return
        }

        state.lastTurnNumber += 1
        state.turnTeamId = team.id
        state.turnPhaseKey = phaseKey
        state.turn = ScoringTurn(
            turnNumber: state.lastTurnNumber,
            teamTurnOrder: team.side,
            shotInTeamTurn: 1
        )
    }

    static func resetTurn(in state: inout MutableState) {
        state.turn = nil
        state.turnTeamId = nil
        state.turnPhaseKey = nil
    }

    static func restoreState(
        _ source: RestorableState,
        into state: inout MutableState
    ) {
        state.phase = source.phase
        state.hintTeamId = source.hintTeamId
        state.turn = source.turn
        state.turnTeamId = source.turnTeamId
        state.turnPhaseKey = source.turnPhaseKey
        state.lastTurnNumber = source.lastTurnNumber
        state.suggestedPlayerId = source.suggestedPlayerId
        state.undoTargetSequence = source.undoTargetSequence
        state.scores = source.scores
        state.attemptCount = source.attemptCount
    }

    static func suggestion(
        after selectedPlayerId: String,
        outcome: ScoringShotOutcome,
        phase: ScoringPhase,
        hintTeamId: String?,
        currentSuggestion: String?
    ) -> String? {
        guard let hintTeamId,
              let hintedTeam = team(id: hintTeamId) else {
            return nil
        }

        if phase.kind == .redemption {
            if outcome == .make {
                return currentSuggestion ?? hintedTeam.players.first?.id
            }
            let players = hintedTeam.players
            guard !players.isEmpty else { return nil }
            let currentIndex = players.firstIndex {
                $0.id == currentSuggestion
            } ?? -1
            return players[(currentIndex + 1) % players.count].id
        }

        return cycleSuggestion(
            after: selectedPlayerId,
            hintTeamId: hintedTeam.id
        )
    }

    static func cycleSuggestion(
        after selectedPlayerId: String,
        hintTeamId: String?
    ) -> String? {
        guard let hintTeamId,
              let hintedTeam = team(id: hintTeamId),
              let otherTeam = teams.first(where: {
                  $0.id != hintedTeam.id
              }) else {
            return nil
        }
        let cycle = hintedTeam.players + otherTeam.players
        guard !cycle.isEmpty,
              let selectedIndex = cycle.firstIndex(where: {
                  $0.id == selectedPlayerId
              }) else {
            return cycle.first?.id
        }
        return cycle[(selectedIndex + 1) % cycle.count].id
    }

    static func score(for outcome: ScoringShotOutcome) -> Int {
        switch outcome {
        case .make:
            1
        case .miss(classification: .di):
            2
        case .miss(classification: .tri):
            3
        case .miss:
            0
        }
    }

    static func leader(in state: MutableState) -> String? {
        let firstScore = state.scores[firstTeamId, default: 0]
        let secondScore = state.scores[secondTeamId, default: 0]
        guard firstScore != secondScore else {
            return nil
        }
        return firstScore > secondScore ? firstTeamId : secondTeamId
    }

    static func team(id: String) -> PreviewTeam? {
        teams.first { $0.id == id }
    }

    static func team(containing playerId: String) -> PreviewTeam? {
        teams.first { team in
            team.players.contains { $0.id == playerId }
        }
    }

    static func requireSession(_ value: String) throws {
        guard value == sessionId else {
            throw ScoringWorkspaceFailure.assignmentRequired
        }
    }

    static func commandId(_ sequence: Int) -> String {
        String(
            format: "50000000-0000-0000-0000-%012d",
            sequence
        )
    }

    static func occurrenceId(_ sequence: Int) -> String {
        String(
            format: "60000000-0000-0000-0000-%012d",
            sequence
        )
    }

    static func historyCursor(
        pinnedVersion: Int,
        beforeSequence: Int
    ) -> String {
        "preview-v1:\(sessionId):\(pinnedVersion):\(beforeSequence)"
    }

    static func historyPosition(
        _ cursor: String?,
        currentVersion: Int
    ) throws -> HistoryPosition {
        guard let cursor, !cursor.isEmpty else {
            return HistoryPosition(
                pinnedVersion: currentVersion,
                beforeSequence: currentVersion + 1
            )
        }
        let parts = cursor.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 4,
              parts[0] == "preview-v1",
              parts[1] == Substring(sessionId),
              let pinnedVersion = Int(parts[2]),
              let beforeSequence = Int(parts[3]),
              pinnedVersion >= 0,
              pinnedVersion <= currentVersion,
              beforeSequence >= 1,
              beforeSequence <= pinnedVersion + 1 else {
            throw ScoringCommandFailure.serviceUnavailable
        }
        return HistoryPosition(
            pinnedVersion: pinnedVersion,
            beforeSequence: beforeSequence
        )
    }
}
