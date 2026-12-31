#if DEBUG && GHOST_PREVIEW
import SwiftUI

struct GhostSpectatorView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var typeSize
    @StateObject private var controller = GhostPreviewController()

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: AppLayout.largeSpacing) {
                heading
                if let score = controller.score {
                    scoreboard(score)
                    if controller.disconnected {
                        Label("Reconnecting · Last known score", systemImage: "wifi.slash")
                            .font(.subheadline)
                            .accessibilityIdentifier("ghost.offline")
                    } else if let prediction = controller.prediction {
                        forecast(prediction, score: score)
                    }
                    ViewThatFits(in: .horizontal) {
                        HStack { versions(score) }
                        VStack(alignment: .leading) { versions(score) }
                    }
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("ghost.versions")
                } else if controller.disconnected {
                    ContentUnavailableView(
                        "Preview unavailable",
                        systemImage: "wifi.slash",
                        description: Text("Check the local test connection.")
                    )
                } else {
                    ProgressView("Connecting to the match")
                        .frame(maxWidth: .infinity)
                }
            }
            .padding(AppLayout.pagePadding)
            .frame(maxWidth: AppLayout.maximumContentWidth, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(Color.appGroupedBackground.ignoresSafeArea())
        .onChange(of: displayed, initial: true) { _, value in
            GhostDisplayedState.record(value)
        }
        .task(id: scenePhase) {
            if scenePhase == .active { await controller.observe() }
            else { controller.disconnect() }
        }
    }

    private var displayed: GhostDisplayedState? {
        controller.score.map { GhostDisplayedState(score: $0, prediction: controller.prediction) }
    }

    private var heading: some View {
        VStack(alignment: .leading, spacing: AppLayout.microSpacing) {
            Text("Ruski Report")
                .font(.title.bold())
                .foregroundStyle(Color.appBrand)
                .accessibilityAddTraits(.isHeader)
            Label("Private preview · Synthetic game", systemImage: "lock.fill")
                .font(.caption.weight(.medium))
                .foregroundStyle(.secondary)
        }
    }

    private func scoreboard(_ score: GhostScoreDTO) -> some View {
        VStack(alignment: .leading, spacing: AppLayout.contentSpacing) {
            Label(status(score), systemImage: score.status == .inProgress ? "dot.radiowaves.left.and.right" : "flag.fill")
                .font(.subheadline.weight(.semibold))
                .accessibilityIdentifier("ghost.status")
            ForEach(score.teams) { team in
                Divider().overlay(.white.opacity(0.3))
                let winner = team.id == score.winnerTeamId
                HStack(spacing: AppLayout.standardSpacing) {
                    if !typeSize.isAccessibilitySize { TeamMonogramView(name: team.name, onBrand: true) }
                    VStack(alignment: .leading, spacing: AppLayout.microSpacing) {
                        Text(team.name)
                            .font(.headline)
                            .fixedSize(horizontal: false, vertical: true)
                        if winner {
                            Label(score.status == .bye ? "Advances" : "Winner", systemImage: "checkmark.circle.fill")
                                .font(.caption.bold())
                        }
                    }
                    Spacer(minLength: 0)
                    if score.canShowScores, let cups = team.score {
                        Text(String(cups))
                            .font(.largeTitle.bold().monospacedDigit())
                            .fixedSize()
                            .accessibilityLabel("\(cups) cups")
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("ghost.score.\(team.id)")
            }
            if (score.status == .inProgress || score.status == .final) &&
                (!score.canShowScores || score.teams.contains(where: { $0.score == nil })) {
                Text("Score unavailable").font(.subheadline)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(AppLayout.heroPadding)
        .foregroundStyle(Color.appOnBrand)
        .background(LinearGradient(
            colors: [Color(red: 0.04, green: 0.13, blue: 0.31), Color(red: 0.08, green: 0.25, blue: 0.49)],
            startPoint: .topLeading, endPoint: .bottomTrailing
        ))
        .clipShape(RoundedRectangle(cornerRadius: AppLayout.surfaceRadius))
    }

    private func forecast(_ prediction: GhostPrediction, score: GhostScoreDTO) -> some View {
        AppSurface(style: .elevated) {
            VStack(alignment: .leading, spacing: AppLayout.microSpacing) {
                Label("GHOST", systemImage: "waveform.path.ecg")
                    .font(.caption.bold())
                    .foregroundStyle(Color.appBrand)
                Text("Win probability")
                    .font(.title2.bold())
                    .accessibilityAddTraits(.isHeader)
                Text(prediction.checkpoint == 0 ? "Pregame" : "\(prediction.checkpoint) attempts per team")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("ghost.checkpoint")
            }
            ForEach(Array(score.teams.enumerated()), id: \.element.id) { index, team in
                let attempts = prediction.historyAttempts[index]
                let percent = prediction.percent(at: index)
                VStack(alignment: .leading, spacing: AppLayout.smallSpacing) {
                    ViewThatFits(in: .horizontal) {
                        HStack {
                            Text(team.name).fixedSize()
                            Spacer(minLength: AppLayout.smallSpacing)
                            Text("\(percent)%").monospacedDigit()
                        }
                        VStack(alignment: .leading) {
                            Text(team.name).fixedSize(horizontal: false, vertical: true)
                            Text("\(percent)%").monospacedDigit()
                        }
                    }
                    .font(.headline)
                    ProgressView(value: Double(percent), total: 100)
                        .tint(index == 0 ? Color.appBrand : Color.appBrandSecondary)
                        .accessibilityHidden(true)
                    Text(attempts == 0 ? "No prior attempts" : "\(attempts) prior attempts")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("ghost.probability.\(team.id)")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("ghost.forecast")
    }

    @ViewBuilder private func versions(_ score: GhostScoreDTO) -> some View {
        Text("Projection v\(score.projectionVersion)")
        if score.sessionId != nil { Text("Session v\(score.sessionVersion)") }
    }

    private func status(_ score: GhostScoreDTO) -> String {
        switch score.status {
        case .scheduled: "Scheduled"
        case .inProgress: "Live score"
        case .final: "Final"
        case .cancelled: "Cancelled"
        case .forfeited: "Forfeit"
        case .bye: "Bye"
        }
    }
}
#endif
