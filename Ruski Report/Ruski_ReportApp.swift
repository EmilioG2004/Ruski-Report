//
//  Ruski_ReportApp.swift
//  Ruski Report
//
//  Created by Emilio Lukas Garci on 5/15/26.
//

import SwiftUI

@main
struct Ruski_ReportApp: App {
    var body: some Scene {
        WindowGroup {
#if DEBUG && GHOST_PREVIEW && SCORING_REHEARSAL
#error("Build the synthetic scorer and internal spectator separately.")
#elseif DEBUG && GHOST_PREVIEW
            GhostSpectatorView()
#elseif DEBUG && SCORING_REHEARSAL
            RehearsalScorerView()
#else
            AppRootView(services: .configured())
#endif
        }
    }
}
