//
//  PublicMatchInsightsUITests.swift
//  Ruski ReportUITests
//

import XCTest

final class PublicMatchInsightsUITests: PreviewAppUITestCase {
    @MainActor
    func testLiveRatesUseBothTeamTotalsAndExcludeFutureComebacks() {
        let app = launchPreviewApp(scenario: "public-states")
        openFeatured("public-live-partial", in: app)
        let red = shooting("team-red", in: app)
        let blue = shooting("team-blue", in: app)
        XCTAssertTrue(red.contains("Red Rockets") && red.contains("60%") && red.contains("3 of 5 attempts"))
        XCTAssertTrue(blue.contains("Blue Barracudas") && blue.contains("40%") && blue.contains("2 of 5 attempts"))
        XCTAssertTrue([red, blue].contains { $0.contains("No other recorded games") })
        assertExists(app.descendants(matching: .any)["match.public.leadChanges"])
        assertExists(app.descendants(matching: .any)["match.public.longestRuns"])
        XCTAssertFalse(app.descendants(matching: .any)["match.public.deficitOvercome"].exists)
    }

    @MainActor
    func testFinalShowsBothDenominatorsAndTheWinnersComeback() {
        let app = launchPreviewApp(scenario: "public-states")
        openFeatured("public-final-complete", in: app)
        XCTAssertTrue(shooting("team-red", in: app).contains("6 of 10 attempts"))
        XCTAssertTrue(shooting("team-blue", in: app).contains("4 of 10 attempts"))
        let comeback = app.descendants(matching: .any)["match.public.deficitOvercome"]
        assertExists(comeback)
        XCTAssertTrue(comeback.label.contains("Red Rockets"))
        XCTAssertTrue(comeback.label.contains("cup"))
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "Match shooting"
        screenshot.lifetime = .keepAlways
        add(screenshot)
        // The first scroll view is the horizontal panel picker. Scroll the
        // actual overview in small steps so a short screen cannot skip a row.
        let scroll = app.scrollViews.containing(.any, identifier: "match.public.deficitOvercome").firstMatch
        assertExists(scroll)
        let from = scroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85))
        let to = scroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.38))
        for _ in 0..<8 where !scroll.frame.contains(comeback.frame) {
            from.press(forDuration: 0.1, thenDragTo: to, withVelocity: .slow, thenHoldForDuration: 0.2)
        }
        XCTAssertTrue(scroll.frame.contains(comeback.frame))
        let flow = XCTAttachment(screenshot: app.screenshot())
        flow.name = "Game flow"
        flow.lifetime = .keepAlways
        add(flow)
    }

    @MainActor
    func testLongNamesAndMissingShootingAtAccessibilitySize() {
        let app = launchPreviewApp(
            scenario: "public-long-content",
            additionalArguments: [
                "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL",
                "-AppleInterfaceStyle", "Dark"
            ]
        )
        openFeatured("public-long-match", in: app)
        let red = shooting("team-red", in: app)
        let blue = shooting("team-blue", in: app)
        XCTAssertTrue(red.contains("Extremely Confident Shooters") && red.contains("Shooting unavailable"))
        XCTAssertTrue(blue.contains("Annual Alumni Collective") && blue.contains("Shooting unavailable"))
        XCTAssertFalse(app.descendants(matching: .any)["match.public.leadChanges"].exists)
        XCTAssertFalse(app.descendants(matching: .any)["match.public.longestRuns"].exists)
    }

    @MainActor
    private func openFeatured(_ id: String, in app: XCUIApplication) {
        let game = app.buttons["home.public.match.\(id)"]
        scrollUntilHittable(game, in: app.scrollViews.firstMatch, attempts: 16)
        game.tap()
        assertExists(app.descendants(matching: .any)["match.public.screen"])
    }

    @MainActor
    private func shooting(_ team: String, in app: XCUIApplication) -> String {
        let row = app.descendants(matching: .any)["match.public.shooting.\(team)"]
        assertExists(row)
        return row.label
    }
}
