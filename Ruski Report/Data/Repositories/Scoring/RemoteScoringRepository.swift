//
//  RemoteScoringRepository.swift
//  Ruski Report
//

import Foundation

nonisolated final class RemoteScoringRepository: ScoringRepository {
    private let apiClient: any APIClient

    init(apiClient: any APIClient) {
        self.apiClient = apiClient
    }

    func assignments() async throws -> [ScoringAssignment] {
        let dtos: [ScoringAssignmentDTO] = try await apiClient.get(
            "scoring/v1/assignments"
        )
        return try dtos.map(LiveScoringMapper.assignment)
    }

    func claim(matchId: String) async throws -> ScoringSessionView {
        let dto: ScoringSessionViewDTO = try await apiClient.post(
            "scoring/v1/matches/\(matchId)/claim",
            body: EmptyScoringRequestDTO()
        )
        return try LiveScoringMapper.session(dto)
    }

    func session(sessionId: String) async throws -> ScoringSessionView {
        let dto: ScoringSessionViewDTO = try await apiClient.get(
            "scoring/v1/sessions/\(sessionId)"
        )
        return try LiveScoringMapper.session(dto)
    }

    func heartbeat(
        sessionId: String,
        fencingToken: String
    ) async throws -> ScoringLease {
        let dto: ScoringLeaseDTO = try await apiClient.post(
            "scoring/v1/sessions/\(sessionId)/heartbeat",
            body: ScoringLeaseRequestDTO(fencingToken: fencingToken)
        )
        return try LiveScoringMapper.lease(dto)
    }

    func release(
        sessionId: String,
        fencingToken: String
    ) async throws -> ScoringLeaseRelease {
        let dto: ScoringLeaseReleaseDTO = try await apiClient.post(
            "scoring/v1/sessions/\(sessionId)/release",
            body: ScoringLeaseRequestDTO(fencingToken: fencingToken)
        )
        return LiveScoringMapper.leaseRelease(dto)
    }

    func submit(
        sessionId: String,
        command: ScoringCommand
    ) async throws -> ScoringReceipt {
        let dto: ScoringReceiptDTO = try await apiClient.post(
            "scoring/v1/sessions/\(sessionId)/commands",
            body: LiveScoringMapper.command(command)
        )
        return try LiveScoringMapper.receipt(dto)
    }

    func receipt(
        sessionId: String,
        commandId: String
    ) async throws -> ScoringReceipt {
        let dto: ScoringReceiptDTO = try await apiClient.get(
            "scoring/v1/sessions/\(sessionId)/receipts/\(commandId)"
        )
        return try LiveScoringMapper.receipt(dto)
    }

    func history(
        sessionId: String,
        cursor: String?
    ) async throws -> ScoringHistoryPage {
        var path = "scoring/v1/sessions/\(sessionId)/history"
        if let cursor {
            var components = URLComponents()
            components.queryItems = [URLQueryItem(name: "cursor", value: cursor)]
            guard let query = components.percentEncodedQuery else {
                throw AppError.invalidURL(path)
            }
            path += "?\(query)"
        }
        let dto: ScoringHistoryPageDTO = try await apiClient.get(path)
        return try LiveScoringMapper.historyPage(dto)
    }

    func undoPreview(sessionId: String) async throws -> ScoringUndoPreview {
        let dto: ScoringUndoPreviewDTO = try await apiClient.get(
            "scoring/v1/sessions/\(sessionId)/undo-preview"
        )
        return try LiveScoringMapper.undoPreview(dto)
    }
}
