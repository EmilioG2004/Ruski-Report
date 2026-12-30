//
//  ScoringCommandIDGenerator.swift
//  Ruski Report
//

import Foundation

nonisolated protocol ScoringCommandIDGenerating: Sendable {
    func next() -> String
}

nonisolated struct UUIDScoringCommandIDGenerator: ScoringCommandIDGenerating {
    func next() -> String {
        UUID().uuidString.lowercased()
    }
}
