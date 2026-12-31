import XCTest

final class PublicBracketPathsUITests: PreviewAppUITestCase {
    @MainActor
    func testExplorePossibleOpponentsAndSwitchTeam() {
        let app = launchPreviewApp(scenario: "public-long-content")
        openPublicTournament(in: app)
        selectPublicTournamentSection("tournament.section.bracket", in: app)
        let button = app.buttons["tournament.paths.open"]
        scrollUntilHittable(button, in: app.scrollViews.firstMatch)
        button.tap()

        let choose = app.buttons["tournament.paths.choose"]
        assertHasAccessibleLabel(choose)
        let final = app.descendants(matching: .any)["tournament.paths.round.bracket-long-final"]
        assertExists(final)
        XCTAssertTrue(final.label.contains("If they advance"))
        XCTAssertTrue(final.label.contains("Green Giants"))
        XCTAssertTrue(final.label.contains("Gold Guardians"))
        let path = XCTAttachment(screenshot: app.screenshot())
        path.name = "Bracket path"
        path.lifetime = .keepAlways
        add(path)

        choose.tap()
        let green = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Green Giants")).firstMatch
        assertExists(green)
        green.tap()
        let other = app.descendants(matching: .any)["tournament.paths.round.bracket-long-other"]
        assertHasAccessibleLabel(other)
        XCTAssertTrue(final.label.contains("North Durham"))
        XCTAssertFalse(final.label.contains("Green Giants"))
        app.buttons["tournament.paths.done"].tap()
        assertExists(button)
    }
}
