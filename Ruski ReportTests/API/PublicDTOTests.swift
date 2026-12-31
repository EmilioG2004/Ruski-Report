//
//  PublicDTOTests.swift
//  Ruski ReportTests
//

import Foundation
import Testing
@testable import Ruski_Report

struct PublicDTOTests {
    @Test func decodesMatchupSamplesAndAcceptsOlderDetails() throws {
        let data = Data(#"""
        {
          "id":"m","stage":"pod_play","sequence":3,"instance":1,
          "status":"scheduled","scoreAvailability":"not_started",
          "correction":{"isCorrection":false},"timestamps":{"updatedAt":"2026-01-01T00:00:00Z"},
          "participants":[],"events":[],"statistics":[],
          "matchupHistory":[{"teamId":"a","games":1,"makes":0,"attempts":3}]
        }
        """#.utf8)
        let decoder = JSONDecoder()
        let detail = try decoder.decode(PublicMatchDTO.self, from: data)
        #expect(detail.matchupHistory == [.init(teamId: "a", games: 1, makes: 0, attempts: 3)])
        var old = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        old.removeValue(forKey: "matchupHistory")
        let prior = try decoder.decode(PublicMatchDTO.self, from: JSONSerialization.data(withJSONObject: old))
        #expect(prior.matchupHistory == nil)
    }

    @Test func decodesEmptyCanonicalDiscoveryEnvelope() throws {
        let data = Data(#"{"contractVersion":2,"tournaments":[]}"#.utf8)
        let envelope = try JSONDecoder().decode(
            PublicTournamentDiscoveryEnvelopeDTO.self,
            from: data
        )

        #expect(envelope.contractVersion == 2)
        #expect(envelope.tournaments.isEmpty)
    }

    @Test func decodesNullableCanonicalScoreValuesWithoutZeroFilling() throws {
        let data = Data(#"""
        {
          "columns": [{
            "key": "shootingPercentage",
            "label": "Shooting %",
            "format": "percentage"
          }],
          "rows": [{
            "id": "row-1",
            "subject": {
              "id": "player-1",
              "displayName": "Player One",
              "type": "player"
            },
            "teamId": "team-1",
            "values": {"shootingPercentage": null}
          }],
          "totals": {"shootingPercentage": null}
        }
        """#.utf8)
        let boxScore = try JSONDecoder().decode(PublicBoxScoreDTO.self, from: data)
        let row = try #require(boxScore.rows.first)
        let rowValueIndex = try #require(
            row.values.index(forKey: "shootingPercentage")
        )
        let totalsValueIndex = try #require(
            boxScore.totals.index(forKey: "shootingPercentage")
        )

        #expect(row.values[rowValueIndex].value == nil)
        #expect(boxScore.totals[totalsValueIndex].value == nil)
    }

    @Test func missingRequiredProjectionFieldFailsDecoding() {
        let data = Data(#"{"tournamentId":"tournament-1","version":4,"source":"canonical"}"#.utf8)

        #expect(throws: DecodingError.self) {
            try JSONDecoder().decode(PublicProjectionDTO.self, from: data)
        }
    }
}
