//
//  AppRootView.swift
//  Ruski Report
//

import SwiftUI

struct AppRootView: View {
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var navigation = AppNavigationController()
    @StateObject private var sheetRouter = AppSheetRouter()
    @StateObject private var homeController: HomeController
    @StateObject private var session: AccountSessionStore
    @StateObject private var scorerSession: ScorerSessionStore
    @StateObject private var scoringWorkspace: ScoringWorkspaceController
    @StateObject private var userBlocking: UserBlockingStore
    @State private var scoringAvailable = false

    private let services: AppServices

    init(services: AppServices = .preview) {
        self.services = services
        _session = StateObject(wrappedValue: services.session)
        _scorerSession = StateObject(wrappedValue: services.scorerSession)
        _scoringWorkspace = StateObject(wrappedValue: services.scoringWorkspace)
        _userBlocking = StateObject(
            wrappedValue: UserBlockingStore(
                blocking: services.userBlocking,
                session: services.session,
                logger: services.logger
            )
        )
        if services.usesCanonicalPublicAPI {
            _homeController = StateObject(
                wrappedValue: HomeController(
                    tournaments: services.tournaments,
                    realtime: services.realtime,
                    logger: services.logger
                )
            )
        } else {
            _homeController = StateObject(
                wrappedValue: HomeController(
                    tournaments: services.tournaments,
                    realtime: services.realtime,
                    logger: services.logger,
                    initialTournament: services.initialTournament
                )
            )
        }
    }

    var body: some View {
        NavigationStack(path: $navigation.path) {
            HomeView(
                state: homeController.state,
                retry: {
                    await homeController.loadActiveTournament()
                }
            )
                .toolbar {
                    if scoringAvailable {
                        ToolbarItem(placement: accountToolbarPlacement) {
                            Button {
                                navigation.path.append(AppRoute.scoring)
                            } label: {
                                Label("Scoring", systemImage: "list.clipboard")
                                    .labelStyle(.iconOnly)
                            }
                            .accessibilityIdentifier("scoring.toolbar")
                        }
                    }
                    ToolbarItem(placement: accountToolbarPlacement) {
                        Button {
                            sheetRouter.showAccount()
                        } label: {
                            Label("Account", systemImage: accountIconName)
                                .labelStyle(.iconOnly)
                        }
                        .accessibilityIdentifier("account.toolbar")
                    }
                }
                .task {
                    await homeController.loadActiveTournament()
                }
                .task {
                    await homeController.observeRealtimeUpdates()
                }
                .navigationDestination(for: AppRoute.self) { route in
                    destination(for: route)
                }
        }
        .sheet(item: $sheetRouter.presentedSheet) { destination in
            switch destination {
            case .account:
                AccountSessionView(
                    session: session,
                    userBlocking: userBlocking,
                    policyLinks: services.policyLinks
                )
            }
        }
        .task {
            await session.restoreSession()
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else {
                await scoringWorkspace.setForeground(false)
                return
            }
            let available = await services.isScoringAvailable()
            guard !Task.isCancelled else { return }
            if let available { scoringAvailable = available }
            if scoringAvailable {
                await scorerSession.restoreSession()
            }
            guard !Task.isCancelled else { return }
            await scoringWorkspace.setForeground(scoringAvailable)
        }
        .task(id: scorerSession.current) {
            await scoringWorkspace.authenticationDidChange()
        }
        .task(id: session.current) {
            await userBlocking.synchronizeWithCurrentSession()
        }
        .environmentObject(navigation)
        .environmentObject(sheetRouter)
        .tint(Color.appBrand)
    }

    @ViewBuilder
    private func destination(for route: AppRoute) -> some View {
        switch route {
        case .scoring:
            ScoringWorkspaceView(session: scorerSession, workspace: scoringWorkspace)
        case .tournamentHistory:
            TournamentHistoryView(
                tournaments: services.tournaments,
                logger: services.logger
            )
        case .tournament(let id):
            TournamentDetailView(
                tournamentId: id,
                tournaments: services.tournaments,
                games: services.games,
                realtime: services.realtime,
                logger: services.logger
            )
        case .match(let context):
            MatchDetailView(
                routeContext: context,
                matches: services.matches,
                games: services.games,
                comments: services.comments,
                commentReports: services.commentReports,
                userBlocking: userBlocking,
                session: session,
                realtime: services.realtime,
                logger: services.logger
            )
        case .canonicalTournament(let context):
            TournamentDetailView(
                routeContext: context,
                tournaments: services.tournaments,
                games: services.games,
                realtime: services.realtime,
                logger: services.logger
            )
        case .canonicalMatch(let context):
            MatchDetailView(
                routeContext: context,
                matches: services.matches,
                tournaments: services.tournaments,
                games: services.games,
                comments: services.comments,
                commentReports: services.commentReports,
                userBlocking: userBlocking,
                session: session,
                realtime: services.realtime,
                logger: services.logger
            )
        }
    }

    private var accountIconName: String {
        switch session.current {
        case .guest:
            "person.crop.circle"
        case .authenticated:
            "person.crop.circle.fill"
        case .admin:
            "person.crop.circle.badge.checkmark"
        }
    }

    private var accountToolbarPlacement: ToolbarItemPlacement {
        #if os(macOS)
        .automatic
        #else
        .topBarTrailing
        #endif
    }
}
