//
//  AppServices.swift
//  Ruski Report
//

import Foundation

struct AppServices {
    static let previewLaunchArgument = "--use-preview-services"

    let games: any GameRepository
    let tournaments: any TournamentRepository
    let matches: any MatchRepository
    let comments: any CommentRepository
    let commentReports: any CommentReportingRepository
    let userBlocking: any UserBlockingRepository
    let session: AccountSessionStore
    let scorerSession: ScorerSessionStore
    let scoringWorkspace: ScoringWorkspaceController
    private let scoringAvailabilityAPIClient: (any APIClient)?
    let realtime: any RealtimeUpdateRepository
    let logger: any AppLogger
    let initialTournament: TournamentPreview
    let usesCanonicalPublicAPI: Bool
    let policyLinks: AppPolicyLinks

    static let preview = preview(scenario: .standard)

    func isScoringAvailable() async -> Bool? {
        guard let scoringAvailabilityAPIClient else { return true }
        do {
            let availability: ScoringAvailability = try await scoringAvailabilityAPIClient.get("scoring/v1/availability")
            return availability.enabled
        } catch AppError.badStatus(code: 404, message: _) {
            return false
        } catch AppError.backend(code: "NOT_FOUND", message: _, details: _) {
            return false
        } catch {
            return nil
        }
    }

    static func preview(scenario: PreviewScenario) -> AppServices {
        let logger = NoopAppLogger()
        let profile = UserProfile(
            id: "preview-user",
            displayName: "Emilio Garcia",
            provider: .localAccount
        )
        let isAuthenticated =
            scenario == .authenticated ||
            scenario == .moderationRejected ||
            scenario == .reporting ||
            scenario == .reportUnavailable ||
            scenario == .blocking
        let tournamentDetail: TournamentDetail
        switch scenario {
        case .empty:
            tournamentDetail = PreviewData.emptyTournamentDetail
        case .longContent:
            tournamentDetail = PreviewData.longContentTournamentDetail
        default:
            tournamentDetail = PreviewData.tournamentDetail
        }
        let publicTournamentDetails: [PublicTournamentDetail] = switch scenario {
        case .empty, .publicZero:
            []
        case .publicTwo:
            [
                PublicDisplayFixtures.tournamentDetail,
                PublicDisplayFixtures.secondaryTournamentDetail
            ]
        case .publicPartialDetail:
            [
                PublicDisplayFixtures.tournamentDetail,
                PublicDisplayFixtures.secondaryTournamentDetail
            ]
        case .longContent, .publicLongContent:
            [PublicDisplayFixtures.longContentTournamentDetail]
        default:
            [PublicDisplayFixtures.tournamentDetail]
        }
        let publicMatchIds = Set(
            publicTournamentDetails.flatMap(\.matches).map(\.id)
        )
        let publicMatchDetails = PublicDisplayFixtures.matchDetailsById.filter {
            publicMatchIds.contains($0.key)
        }
        let usesCanonicalPublicAPI: Bool
        switch scenario {
        case .publicZero, .publicTwo, .publicStates, .publicLongContent,
             .publicOffline, .publicRecovering, .publicPartialDetail:
            usesCanonicalPublicAPI = true
        default:
            usesCanonicalPublicAPI = false
        }
        let tournamentNetworkCondition: PreviewNetworkCondition = switch scenario {
        case .unavailable, .publicOffline:
            .unavailable
        case .recovering, .publicRecovering:
            .delayedRecovery
        default:
            .available
        }

        let blockingState = PreviewUserBlockingState()
        let previewScorer = ScorerSessionDetails(
            profile: ScorerProfile(id: "00000000-0000-4000-8000-000000000001", displayName: "Preview Scorekeeper"),
            expiresAt: "2099-01-01T00:00:00.000Z"
        )
        let isScorerAuthenticated = scenario == .scoring || scenario == .scoringNewMatch
        let scorerSession = ScorerSessionStore(
            initialSession: isScorerAuthenticated ? .signedIn(previewScorer) : .signedOut,
            authentication: PreviewScorerAuthenticationRepository(session: previewScorer),
            credentials: InMemorySessionCredentialStore(
                token: isScorerAuthenticated ? "preview-scoring-session-token" : nil
            ),
            logger: logger
        )

        return AppServices(
            games: PreviewGameRepository(),
            tournaments: PreviewTournamentRepository(
                detail: tournamentDetail,
                publicDetails: publicTournamentDetails,
                unavailablePublicDetailIds: scenario == .publicPartialDetail
                    ? [PublicDisplayFixtures.secondaryTournamentId]
                    : [],
                networkCondition: tournamentNetworkCondition
            ),
            matches: PreviewMatchRepository(
                publicMatchDetails: publicMatchDetails
            ),
            comments: PreviewCommentRepository(
                blockingState: blockingState,
                postError: previewCommentPostError(for: scenario)
            ),
            commentReports: PreviewCommentReportingRepository(
                result: previewCommentReportResult(for: scenario)
            ),
            userBlocking: PreviewUserBlockingRepository(state: blockingState),
            session: AccountSessionStore(
                initialSession: isAuthenticated ? .authenticated(profile) : .guest,
                authentication: PreviewAuthenticationRepository(profile: profile),
                credentials: InMemorySessionCredentialStore(
                    token: isAuthenticated ? "preview-session-token" : nil
                ),
                logger: logger
            ),
            scorerSession: scorerSession,
            scoringWorkspace: ScoringWorkspaceController(
                repository: PreviewScoringRepository(scenario: scenario == .scoringNewMatch ? .scoringNewMatch : .resumableMatch),
                scorerSession: scorerSession,
                logger: logger
            ),
            scoringAvailabilityAPIClient: nil,
            realtime: NoopRealtimeUpdateRepository(),
            logger: logger,
            initialTournament: tournamentDetail.preview,
            usesCanonicalPublicAPI: usesCanonicalPublicAPI,
            policyLinks: .productionFallback
        )
    }

    private static func previewCommentPostError(
        for scenario: PreviewScenario
    ) -> Error {
        guard scenario == .moderationRejected else {
            return AppError.unsupported("Preview comments are read-only.")
        }

        return AppError.backend(
            code: "VALIDATION_FAILED",
            message: "Unsafe backend moderation details.",
            details: [
                AppErrorDetail(
                    code: "COMMENT_CONTENT_NOT_ALLOWED",
                    message: "Matched a private moderation rule.",
                    path: "body"
                )
            ]
        )
    }

    private static func previewCommentReportResult(
        for scenario: PreviewScenario
    ) -> Result<CommentReportReceipt, Error> {
        if scenario == .reportUnavailable {
            return .failure(
                AppError.backend(
                    code: "NOT_FOUND",
                    message: "Unsafe server removal details.",
                    details: [
                        AppErrorDetail(
                            code: "COMMENT_NOT_AVAILABLE",
                            message: "Internal comment lookup failed.",
                            path: "commentId"
                        )
                    ]
                )
            )
        }

        return .success(
            CommentReportReceipt(
                id: "report-preview",
                status: "open",
                submittedAt: "2026-07-23T12:00:00.000Z",
                alreadyReported: false
            )
        )
    }

    static func configured(
        bundle: Bundle = .main,
        processInfo: ProcessInfo = .processInfo
    ) -> AppServices {
        if processInfo.arguments.contains(previewLaunchArgument) {
            return preview(
                scenario: PreviewScenario.resolve(from: processInfo.arguments)
            )
        }

        let logger = OSLogAppLogger()
        let config: AppConfig

        do {
            config = try AppConfig.load(bundle: bundle, processInfo: processInfo)
        } catch {
            logger.log(
                .warning,
                "Unable to load app config; using fallback configuration",
                metadata: ["error": String(describing: error)]
            )
            config = .fallback
        }

        return live(config: config, logger: logger)
    }

    static func live(
        config: AppConfig = .fallback,
        logger: any AppLogger = OSLogAppLogger()
    ) -> AppServices {
        let credentials = KeychainSessionCredentialStore()
        let apiClient = URLSessionAPIClient(
            baseURL: config.apiBaseURL,
            session: URLSession(
                configuration: .default,
                delegate: AccountScopedRedirectDelegate(scope: .publicAccount),
                delegateQueue: nil
            ),
            authorizer: BearerTokenRequestAuthorizer(credentials: credentials)
        )
        let session = AccountSessionStore(
            authentication: RemoteAuthenticationRepository(apiClient: apiClient),
            credentials: credentials,
            logger: logger
        )
        let scorerCredentials = KeychainSessionCredentialStore(service: AppBundleIdentity.scoringSessionCredentialService)
        let scoringConfiguration = URLSessionConfiguration.ephemeral
        scoringConfiguration.httpShouldSetCookies = false
        scoringConfiguration.httpCookieStorage = nil
        scoringConfiguration.timeoutIntervalForRequest = 10
        scoringConfiguration.timeoutIntervalForResource = 15
        let scoringTransport = URLSession(
            configuration: scoringConfiguration,
            delegate: AccountScopedRedirectDelegate(scope: .scorekeeper),
            delegateQueue: nil
        )
        let scoringAPIClient = URLSessionAPIClient(
            baseURL: config.apiBaseURL,
            session: scoringTransport,
            authorizer: BearerTokenRequestAuthorizer(credentials: scorerCredentials, scope: .scorekeeper)
        )
        let scoringIssuanceAPIClient = URLSessionAPIClient(baseURL: config.apiBaseURL, session: scoringTransport)
        let scorerSession = ScorerSessionStore(
            authentication: RemoteScorerAuthenticationRepository(
                issuanceAPIClient: scoringIssuanceAPIClient,
                sessionAPIClient: scoringAPIClient
            ),
            credentials: scorerCredentials,
            logger: logger
        )

        return AppServices(
            games: RemoteGameRepository(apiClient: apiClient),
            tournaments: RemoteTournamentRepository(apiClient: apiClient),
            matches: RemoteMatchRepository(apiClient: apiClient),
            comments: RemoteCommentRepository(apiClient: apiClient, session: session),
            commentReports: RemoteCommentReportingRepository(
                apiClient: apiClient,
                session: session
            ),
            userBlocking: RemoteUserBlockingRepository(
                apiClient: apiClient,
                session: session
            ),
            session: session,
            scorerSession: scorerSession,
            scoringWorkspace: ScoringWorkspaceController(
                repository: RemoteScoringRepository(apiClient: scoringAPIClient),
                scorerSession: scorerSession,
                logger: logger
            ),
            scoringAvailabilityAPIClient: scoringIssuanceAPIClient,
            realtime: URLSessionSocketIORealtimeUpdateRepository(
                apiBaseURL: config.apiBaseURL,
                logger: logger
            ),
            logger: logger,
            initialTournament: PreviewData.tournamentPreview,
            usesCanonicalPublicAPI: true,
            policyLinks: config.policyLinks
        )
    }
}

nonisolated private struct ScoringAvailability: Decodable {
    let enabled: Bool
}
