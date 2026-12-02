//
//  HomeController.swift
//  Ruski Report
//

import Combine
import Foundation

@MainActor
final class HomeController: ObservableObject {
    @Published private(set) var state: HomeViewState = .idle

    private let tournaments: any TournamentRepository
    private let realtime: any RealtimeUpdateRepository
    private let logger: any AppLogger
    private let mode: Mode
    private var cachedTournaments: [TournamentPreview.ID: TournamentPreview]
    private var loadGeneration = 0
    private var canonicalRefreshCoordinator = CanonicalHomeRefreshCoordinator()
    private var canonicalRefreshTask: Task<Void, Never>?

    private enum Mode {
        case legacy
        case canonical
    }

    init(
        tournaments: any TournamentRepository,
        realtime: any RealtimeUpdateRepository = NoopRealtimeUpdateRepository(),
        logger: any AppLogger,
        initialTournament: TournamentPreview
    ) {
        self.tournaments = tournaments
        self.realtime = realtime
        self.logger = logger
        self.mode = .legacy
        self.cachedTournaments = [initialTournament.id: initialTournament]
    }

    init(
        tournaments: any TournamentRepository,
        realtime: any RealtimeUpdateRepository = NoopRealtimeUpdateRepository(),
        logger: any AppLogger
    ) {
        self.tournaments = tournaments
        self.realtime = realtime
        self.logger = logger
        self.mode = .canonical
        self.cachedTournaments = [:]
    }

    func loadActiveTournament() async {
        await loadActiveTournament(showLoading: true, showFailure: true)
    }

    func observeRealtimeUpdates() async {
        for await update in realtime.updates(subscription: .all) {
            switch mode {
            case .legacy:
                guard update.type == .tournamentUpdated ||
                        update.type == .connectionReady else {
                    continue
                }
                await loadLegacy(showLoading: false, showFailure: false)
            case .canonical:
                enqueueCanonicalRefresh(for: update)
            }
        }
    }

    private func loadActiveTournament(
        showLoading: Bool,
        showFailure: Bool
    ) async {
        switch mode {
        case .legacy:
            await loadLegacy(showLoading: showLoading, showFailure: showFailure)
        case .canonical:
            canonicalRefreshTask?.cancel()
            canonicalRefreshTask = nil
            canonicalRefreshCoordinator = CanonicalHomeRefreshCoordinator()
            let screen = await loadCanonical(
                showLoading: showLoading,
                showFailure: showFailure
            )
            if let screen {
                canonicalRefreshCoordinator.reset(to: screen)
            }
        }
    }

    private func loadLegacy(
        showLoading: Bool,
        showFailure: Bool
    ) async {
        let generation = beginLoad(showLoading: showLoading)

        do {
            let loadedTournament = try await tournaments.activeTournament()
            let detail = await loadTournamentDetail(for: loadedTournament)
            guard generation == loadGeneration else {
                return
            }
            cachedTournaments[loadedTournament.id] = loadedTournament
            state = .loaded(
                HomeScreen(
                    tournament: loadedTournament,
                    detail: detail
                )
            )
        } catch {
            guard generation == loadGeneration else {
                return
            }
            logger.log(
                .warning,
                "Unable to load active tournament",
                metadata: ["error": String(describing: error)]
            )
            if showFailure {
                state = .failed(
                    message: AppErrorMessageFormatter.message(
                        from: error,
                        fallback: "Unable to load the active tournament."
                    )
                )
            }
        }
    }

    private func loadCanonical(
        showLoading: Bool,
        showFailure: Bool
    ) async -> PublicHomeScreen? {
        let generation = beginLoad(showLoading: showLoading)

        do {
            let summaries = try await tournaments.activeTournaments()
            var details: [String: PublicTournamentDetail] = [:]
            for summary in summaries {
                do {
                    let detail = try await tournaments.tournament(
                        id: summary.id,
                        projectionVersion: summary.projection.version
                    )
                    guard detail.projection == summary.projection else {
                        throw PublicContractValidationError.incoherent(
                            "Home detail did not match its discovered projection."
                        )
                    }
                    details[summary.id] = detail
                } catch {
                    logger.log(
                        .warning,
                        "Unable to load a canonical home tournament detail",
                        metadata: [
                            "error": String(describing: error),
                            "tournamentId": summary.id,
                            "projectionVersion": String(summary.projection.version)
                        ]
                    )
                }
            }

            guard generation == loadGeneration else {
                return nil
            }
            let screen = PublicHomeScreen(
                tournaments: summaries,
                detailsByTournamentId: details
            )
            state = .canonicalLoaded(screen)
            return screen
        } catch {
            guard generation == loadGeneration else {
                return nil
            }
            logger.log(
                .warning,
                "Unable to load active canonical tournaments",
                metadata: ["error": String(describing: error)]
            )
            if showFailure {
                state = .failed(
                    message: AppErrorMessageFormatter.message(
                        from: error,
                        fallback: "Unable to load active tournaments."
                    )
                )
            }
            return nil
        }
    }

    func tournament(id: TournamentPreview.ID) -> TournamentPreview? {
        cachedTournaments[id]
    }

    private func loadTournamentDetail(
        for tournament: TournamentPreview
    ) async -> TournamentDetail? {
        do {
            return try await tournaments.tournament(id: tournament.id)
        } catch {
            logger.log(
                .warning,
                "Unable to load home score feed",
                metadata: [
                    "error": String(describing: error),
                    "tournamentId": tournament.id
                ]
            )
            return nil
        }
    }

    private func beginLoad(showLoading: Bool) -> Int {
        loadGeneration += 1
        if showLoading {
            state = .loading
        }
        return loadGeneration
    }

    private func enqueueCanonicalRefresh(for update: RealtimeUpdate) {
        canonicalRefreshCoordinator.enqueue(update)
        startCanonicalRefreshWorkerIfNeeded()
    }

    private func startCanonicalRefreshWorkerIfNeeded() {
        guard canonicalRefreshTask == nil,
              canonicalRefreshCoordinator.hasPendingWork else {
            return
        }
        canonicalRefreshTask = Task { [weak self] in
            await self?.drainCanonicalRefreshes()
        }
    }

    private func drainCanonicalRefreshes() async {
        while !Task.isCancelled,
              let work = canonicalRefreshCoordinator.nextWork() {
            switch work {
            case .rediscover:
                let screen = await loadCanonical(
                    showLoading: false,
                    showFailure: false
                )
                canonicalRefreshCoordinator.completeRediscovery(with: screen)
            case .tournament(let tournamentId, let projectionVersion):
                let completion = await refreshCanonicalTournament(
                    id: tournamentId,
                    projectionVersion: projectionVersion,
                    work: work
                )
                canonicalRefreshCoordinator.completeTargeted(
                    work,
                    completion: completion
                )
            }
        }
        canonicalRefreshTask = nil
        startCanonicalRefreshWorkerIfNeeded()
    }

    private func refreshCanonicalTournament(
        id tournamentId: String,
        projectionVersion: Int64,
        work: CanonicalHomeRefreshCoordinator.Work
    ) async -> CanonicalHomeRefreshCoordinator.TargetedCompletion {
        let generation = beginLoad(showLoading: false)
        do {
            let detail = try await tournaments.tournament(
                id: tournamentId,
                projectionVersion: projectionVersion
            )
            guard detail.id == tournamentId,
                  detail.projection.tournamentId == tournamentId,
                  detail.projection.version == projectionVersion else {
                throw PublicContractValidationError.incoherent(
                    "Targeted home detail did not match its requested projection."
                )
            }
            guard generation == loadGeneration,
                  canonicalRefreshCoordinator.canApply(work) else {
                return .superseded
            }
            guard case .canonicalLoaded(let current) = state,
                  let index = current.tournaments.firstIndex(where: {
                      $0.id == tournamentId
                  }) else {
                return .failed
            }
            var summaries = current.tournaments
            summaries[index] = detail.summary
            var details = current.detailsByTournamentId
            details[tournamentId] = detail
            state = .canonicalLoaded(
                PublicHomeScreen(
                    tournaments: summaries,
                    detailsByTournamentId: details
                )
            )
            return .applied
        } catch is CancellationError {
            return .superseded
        } catch {
            guard generation == loadGeneration else {
                return .superseded
            }
            logger.log(
                .warning,
                "Unable to refresh a canonical home tournament",
                metadata: [
                    "error": String(describing: error),
                    "tournamentId": tournamentId,
                    "projectionVersion": String(projectionVersion)
                ]
            )
            return .failed
        }
    }
}
