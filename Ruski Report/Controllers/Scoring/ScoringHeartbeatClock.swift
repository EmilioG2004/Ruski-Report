//
//  ScoringHeartbeatClock.swift
//  Ruski Report
//

import Foundation

nonisolated protocol ScoringHeartbeatClock: Sendable {
    func sleep(for duration: Duration) async throws
}

nonisolated struct ContinuousScoringHeartbeatClock: ScoringHeartbeatClock {
    func sleep(for duration: Duration) async throws {
        try await ContinuousClock().sleep(for: duration)
    }
}
