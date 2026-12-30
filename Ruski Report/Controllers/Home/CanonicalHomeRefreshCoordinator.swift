//
//  CanonicalHomeRefreshCoordinator.swift
//  Ruski Report
//

import Foundation

/// Reduces realtime bursts to the smallest safe refresh while tracking the
/// contiguous projection versions observed for each active tournament.
nonisolated struct CanonicalHomeRefreshCoordinator {
    enum Work: Equatable {
        case rediscover
        case tournament(id: String, projectionVersion: Int64)
    }

    enum TargetedCompletion {
        case applied
        case superseded
        case failed
    }

    private var loadedVersions: [String: Int64] = [:]
    private var observedVersions: [String: Int64] = [:]
    private var pendingVersions: [String: Int64] = [:]
    private var rediscoveryPending = false
    private var activeWork: Work?

    var hasPendingWork: Bool {
        rediscoveryPending || !pendingVersions.isEmpty
    }

    mutating func reset(to screen: PublicHomeScreen) {
        loadedVersions = versions(in: screen)
        observedVersions = loadedVersions
        pendingVersions = [:]
        rediscoveryPending = false
        activeWork = nil
    }

    mutating func enqueue(_ update: RealtimeUpdate) {
        switch update.type {
        case .connectionReady:
            requireRediscovery()
        case .tournamentUpdated:
            if isKnownStaleOrCurrent(update) {
                return
            }
            guard update.metadata?["membershipMayHaveChanged"] == .bool(false) else {
                requireRediscovery()
                return
            }
            enqueueTargeted(update, requiresMatchIdentity: false)
        case .matchUpdated:
            enqueueTargeted(update, requiresMatchIdentity: true)
        case .commentsUpdated, .error, .unknown:
            break
        }
    }

    mutating func nextWork() -> Work? {
        guard activeWork == nil else {
            return nil
        }
        if rediscoveryPending {
            rediscoveryPending = false
            activeWork = .rediscover
            return activeWork
        }
        guard let next = pendingVersions.min(by: { left, right in
            left.key < right.key
        }) else {
            return nil
        }
        pendingVersions[next.key] = nil
        activeWork = .tournament(
            id: next.key,
            projectionVersion: next.value
        )
        return activeWork
    }

    func canApply(_ work: Work) -> Bool {
        guard activeWork == work, !rediscoveryPending else {
            return false
        }
        guard case .tournament(let tournamentId, let projectionVersion) = work else {
            return true
        }
        return (pendingVersions[tournamentId] ?? projectionVersion) <= projectionVersion
    }

    mutating func completeTargeted(
        _ work: Work,
        completion: TargetedCompletion
    ) {
        guard activeWork == work,
              case .tournament(let tournamentId, let projectionVersion) = work else {
            return
        }
        activeWork = nil

        switch completion {
        case .applied:
            loadedVersions[tournamentId] = projectionVersion
            if let pending = pendingVersions[tournamentId],
               pending <= projectionVersion {
                pendingVersions[tournamentId] = nil
            }
            observedVersions[tournamentId] = max(
                projectionVersion,
                pendingVersions[tournamentId] ?? projectionVersion
            )
        case .superseded:
            break
        case .failed:
            if pendingVersions[tournamentId] != nil {
                requireRediscovery()
            } else {
                observedVersions[tournamentId] = loadedVersions[tournamentId]
            }
        }
    }

    mutating func completeRediscovery(with screen: PublicHomeScreen?) {
        guard activeWork == .rediscover else {
            return
        }
        activeWork = nil
        guard let screen else {
            pendingVersions = [:]
            observedVersions = loadedVersions
            return
        }

        loadedVersions = versions(in: screen)
        pendingVersions = pendingVersions.filter { tournamentId, version in
            guard let loaded = loadedVersions[tournamentId] else {
                return true
            }
            return version > loaded
        }
        observedVersions = loadedVersions
        for (tournamentId, version) in pendingVersions {
            observedVersions[tournamentId] = max(
                observedVersions[tournamentId] ?? version,
                version
            )
        }
    }

    private mutating func enqueueTargeted(
        _ update: RealtimeUpdate,
        requiresMatchIdentity: Bool
    ) {
        guard activeWork != .rediscover else {
            requireRediscovery()
            return
        }
        guard let tournamentId = update.tournamentId,
              !tournamentId.isEmpty,
              let projectionVersion = update.projectionVersion,
              projectionVersion > 0,
              !requiresMatchIdentity || update.matchId?.isEmpty == false,
              let loadedVersion = loadedVersions[tournamentId] else {
            requireRediscovery()
            return
        }
        let observedVersion = observedVersions[tournamentId] ?? loadedVersion
        guard projectionVersion > observedVersion else {
            return
        }
        guard projectionVersion == observedVersion + 1 else {
            requireRediscovery()
            return
        }
        observedVersions[tournamentId] = projectionVersion
        pendingVersions[tournamentId] = max(
            projectionVersion,
            pendingVersions[tournamentId] ?? projectionVersion
        )
    }

    private mutating func requireRediscovery() {
        rediscoveryPending = true
        pendingVersions = [:]
        observedVersions = loadedVersions
    }

    private func isKnownStaleOrCurrent(_ update: RealtimeUpdate) -> Bool {
        guard let tournamentId = update.tournamentId,
              let projectionVersion = update.projectionVersion,
              let loadedVersion = loadedVersions[tournamentId] else {
            return false
        }
        return projectionVersion <= (observedVersions[tournamentId] ?? loadedVersion)
    }

    private func versions(in screen: PublicHomeScreen) -> [String: Int64] {
        Dictionary(uniqueKeysWithValues: screen.tournaments.map {
            ($0.id, $0.projection.version)
        })
    }
}
