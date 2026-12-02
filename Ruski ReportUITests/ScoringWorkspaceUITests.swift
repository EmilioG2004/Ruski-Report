import XCTest

final class ScoringWorkspaceUITests: PreviewAppUITestCase {
    @MainActor
    func testScoringHasItsOwnSignIn() {
        let app = launchPreviewApp()
        let scoring = app.buttons["scoring.toolbar"]
        assertHasAccessibleLabel(scoring)
        scoring.tap()

        assertExists(app.textFields["scoring.auth.loginName"])
        assertExists(app.secureTextFields["scoring.auth.password"])
        XCTAssertFalse(app.buttons["scoring.auth.submit"].isEnabled)
    }

    @MainActor
    func testReturningScorekeeperResumesAssignedMatchAndSignsOut() {
        let app = launchPreviewApp(scenario: "scoring")
        let scoring = app.buttons["scoring.toolbar"]
        assertExists(scoring)
        scoring.tap()

        assertHasAccessibleLabel(app.staticTexts["scoring.workspace.profile"])
        let owned = app.staticTexts["scoring.workspace.owned"]
        let list = app.collectionViews.firstMatch
        for _ in 0..<6 where !owned.exists { list.swipeUp() }
        assertExists(app.staticTexts["scoring.workspace.owned"])
        let signOut = app.buttons["scoring.workspace.signOut"]
        assertExists(signOut)
        signOut.tap()
        assertExists(app.textFields["scoring.auth.loginName"])
    }

    @MainActor
    func testScorekeeperCanStartScoreUndoAndFinalizeAfterRepeatedOvertime() {
        let app = launchPreviewApp(scenario: "scoring-new-match", additionalArguments: ["-AppleInterfaceStyle", "Light"])
        let scoring = app.buttons["scoring.toolbar"]
        assertExists(scoring)
        scoring.tap()

        tapScoringButton("scoring.assignment.30000000-0000-0000-0000-000000000001", in: app)
        tapScoringButton("scoring.start", in: app)
        assertMode("Guy-to-Guy", in: app)
        chooseOpeningTeam(for: "begin_normal", in: app)
        assertMode("Normal Play", in: app)

        for marker in ["make", "miss", "splashOut", "guy", "di", "tri", "vom"] {
            tapScoringButton("scoring.shot.\(marker)", in: app)
        }

        chooseOpeningTeam(for: "enter_redemption", in: app)
        chooseOpeningTeam(for: "begin_overtime", in: app)
        assertMode("Overtime 1", in: app)
        chooseOpeningTeam(for: "enter_redemption", in: app)
        assertMode("Redemption · Overtime 1", in: app)
        chooseOpeningTeam(for: "begin_overtime", in: app)
        assertMode("Overtime 2", in: app)
        attachScorecardScreenshot(app, name: "Scoring in second overtime")

        tapScoringButton("scoring.undo", in: app)
        let undoAlert = app.alerts["Undo last action?"]
        assertExists(undoAlert)
        undoAlert.buttons.matching(identifier: "scoring.undo.confirm").firstMatch.tap()
        assertMode("Redemption · Overtime 1", in: app)

        chooseOpeningTeam(for: "begin_overtime", in: app)
        tapScoringButton("scoring.finalize", in: app)
        let finalAlert = app.alerts["Finalize this match?"]
        assertExists(finalAlert)
        finalAlert.buttons.matching(identifier: "scoring.finalize.confirm").firstMatch.tap()

        assertExists(app.staticTexts["scoring.status.final"])
        assertDisappears(app.buttons["scoring.shot.make"])
    }

    @MainActor
    func testScorecardRemainsReachableAtAccessibilityTextSizeInDarkMode() {
        let app = launchPreviewApp(scenario: "scoring-new-match", additionalArguments: [
            "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL",
            "-AppleInterfaceStyle", "Dark"
        ])
        let scoring = app.buttons["scoring.toolbar"]
        assertHasAccessibleLabel(scoring)
        scoring.tap()
        tapScoringButton("scoring.assignment.30000000-0000-0000-0000-000000000001", in: app)
        tapScoringButton("scoring.start", in: app)
        chooseOpeningTeam(for: "begin_normal", in: app)
        tapScoringButton("scoring.shot.make", in: app)
        assertMode("Normal Play", in: app)
        attachScorecardScreenshot(app, name: "Scoring with accessibility text in dark mode")
    }

    @MainActor
    private func tapScoringButton(_ identifier: String, in app: XCUIApplication) {
        let button = app.buttons[identifier]
        let list = app.collectionViews.firstMatch
        assertExists(list)
        for _ in 0..<6 where !button.isHittable {
            list.swipeUp()
        }
        for _ in 0..<6 where !button.isHittable {
            list.swipeDown()
        }
        XCTAssertTrue(button.isHittable, "Expected \(identifier) to be available")
        XCTAssertFalse(button.label.isEmpty)
        let enabled = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == true AND enabled == true"),
            object: button
        )
        XCTAssertEqual(XCTWaiter.wait(for: [enabled], timeout: 5), .completed)
        button.tap()
    }

    @MainActor
    private func chooseOpeningTeam(for action: String, in app: XCUIApplication) {
        tapScoringButton("scoring.mode.\(action)", in: app)
        let team = app.buttons.matching(identifier: "scoring.team.1").firstMatch
        if team.waitForExistence(timeout: 2) {
            team.tap()
            return
        }
        let namedTeam = app.buttons["North Table"]
        assertExists(namedTeam)
        namedTeam.tap()
    }

    @MainActor
    private func assertMode(_ name: String, in app: XCUIApplication) {
        let phase = app.staticTexts["scoring.currentMode"]
        let expectation = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == true AND label CONTAINS %@", name),
            object: phase
        )
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: 5), .completed)
    }

    @MainActor
    private func attachScorecardScreenshot(_ app: XCUIApplication, name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
