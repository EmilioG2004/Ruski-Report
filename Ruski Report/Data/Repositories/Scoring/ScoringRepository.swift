//
//  ScoringRepository.swift
//  Ruski Report
//

import Foundation

nonisolated protocol ScoringRepository {
    func assignments() async throws -> [ScoringAssignment]
    func claim(matchId: String) async throws -> ScoringSessionView
    func session(sessionId: String) async throws -> ScoringSessionView
    func heartbeat(
        sessionId: String,
        fencingToken: String
    ) async throws -> ScoringLease
    func release(
        sessionId: String,
        fencingToken: String
    ) async throws -> ScoringLeaseRelease
    func submit(
        sessionId: String,
        command: ScoringCommand
    ) async throws -> ScoringReceipt
    func receipt(
        sessionId: String,
        commandId: String
    ) async throws -> ScoringReceipt
    func history(
        sessionId: String,
        cursor: String?
    ) async throws -> ScoringHistoryPage
    func undoPreview(sessionId: String) async throws -> ScoringUndoPreview
}
