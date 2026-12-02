import SwiftUI

struct ScoringScorecardView: View {
    let state: ScoringMatchState
    let ownsLease: Bool
    let transportState: ScoringTransportState
    let historyState: ScoringHistoryState
    let undoPreview: ScoringUndoPreview?
    let errorMessage: String?
    let onSubmit: (ScoringAction) -> Void
    let onLoadMoreHistory: () -> Void
    let onRequestUndo: () -> Void
    let onConfirmUndo: () -> Void
    let onCancelUndo: () -> Void
    let onRetry: () -> Void

    @ScaledMetric(relativeTo: .body) private var markerWidth = 104.0
    @State private var playerOverride: PlayerOverride?
    @State private var teamSelection: TeamSelection?
    @State private var confirmsUndo = false
    @State private var confirmsFinal = false

    var body: some View {
        Group {
            scoreboard
            if ownsLease && state.status != .final {
                scoringControls
            }
            if state.status != .scheduled {
                history
            }
        }
    }

    private var scoreboard: some View {
        Section {
            AppSurface(style: .elevated) {
                ViewThatFits(in: .horizontal) {
                    HStack {
                        matchStatus
                        Spacer(minLength: AppLayout.smallSpacing)
                        if !showsShotControls, let phase = state.phase { phaseLabel(phase) }
                    }
                    VStack(alignment: .leading, spacing: AppLayout.smallSpacing) {
                        matchStatus
                        if !showsShotControls, let phase = state.phase { phaseLabel(phase) }
                    }
                }

                ForEach(state.participants.all) { team in
                    HStack(alignment: .firstTextBaseline, spacing: AppLayout.standardSpacing) {
                        Text(team.displayName)
                            .font(.headline)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: AppLayout.smallSpacing)
                        Text(team.score.map(String.init) ?? "—")
                            .font(.title2.weight(.bold).monospacedDigit())
                            .foregroundStyle(Color.appBrand)
                            .accessibilityLabel(team.score.map { "\(team.displayName), \($0) cups" } ?? "\(team.displayName), score unavailable")
                            .accessibilityIdentifier("scoring.score.\(team.side)")
                    }
                }

                if let turn = state.turn {
                    Text("Turn \(turn.turnNumber) · Shot \(turn.shotInTeamTurn)")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("scoring.turn")
                }
            }
            .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
            .listRowBackground(Color.clear)

            if transportState == .submitting {
                ProgressView("Saving score…")
                    .accessibilityIdentifier("scoring.saving")
            }
            if transportState == .reconciling {
                Button("Reconnect", action: onRetry)
                    .accessibilityIdentifier("scoring.reconnect")
            }
            if let errorMessage {
                Text(errorMessage)
                    .font(.callout)
                    .foregroundStyle(.red)
                    .accessibilityIdentifier("scoring.scorecard.error")
            }
        }
    }

    private var matchStatus: some View {
        StatusPill(text: state.status.title, style: statusStyle)
            .accessibilityIdentifier("scoring.status.\(state.status.rawValue)")
    }

    private var statusStyle: StatusPill.Style {
        switch state.status {
        case .scheduled: .scheduled
        case .inProgress: .live
        case .final: .final
        }
    }

    private func phaseLabel(_ phase: ScoringPhase) -> some View {
        Text(phase.title)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(Color.appBrand)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(Color.appBrand.opacity(0.14), in: Capsule())
            .accessibilityLabel("Mode, \(phase.title)")
            .accessibilityIdentifier("scoring.phase")
    }

    @ViewBuilder
    private var scoringControls: some View {
        if state.allowedActions.contains(.start) {
            Section {
                Button("Start") { onSubmit(.start) }
                    .fontWeight(.semibold)
                    .disabled(!canSubmit)
                    .accessibilityIdentifier("scoring.start")
            }
        }

        if showsShotControls {
            Section("Record a Shot") {
                if let phase = state.phase { phaseLabel(phase) }
                shooterPicker
                LazyVGrid(
                    columns: [GridItem(.adaptive(minimum: min(markerWidth, 220)), spacing: AppLayout.smallSpacing)],
                    spacing: AppLayout.smallSpacing
                ) {
                    ForEach(ScoreButton.allCases.filter { state.allowedActions.contains($0.kind) }) { choice in
                        scoreButton(choice)
                    }
                }
            }
        }

        if TeamSelection.allCases.contains(where: { state.allowedActions.contains($0.kind) }) {
            Section("Play Mode") {
                ForEach(TeamSelection.allCases.filter { state.allowedActions.contains($0.kind) }) { selection in
                    Button(selection.title) { teamSelection = selection }
                        .disabled(!canSubmit)
                        .accessibilityIdentifier("scoring.mode.\(selection.kind.rawValue)")
                        .confirmationDialog(selection.prompt, isPresented: teamDialog(for: selection), titleVisibility: .visible) {
                            ForEach(state.participants.all) { team in
                                Button(team.displayName) { onSubmit(selection.action(for: team.id)) }
                                    .accessibilityIdentifier("scoring.team.\(team.side)")
                            }
                        }
                }
            }
        }

        if state.allowedActions.contains(.undo) || state.allowedActions.contains(.finalize) {
            Section {
                if state.allowedActions.contains(.undo) {
                    Button("Undo", action: onRequestUndo)
                        .disabled(!canSubmit || state.undoTargetSequence == nil)
                        .accessibilityIdentifier("scoring.undo")
                        .onChange(of: undoPreview?.targetSequence) { _, sequence in
                            confirmsUndo = sequence != nil
                        }
                        .alert("Undo last action?", isPresented: $confirmsUndo, presenting: undoPreview) { _ in
                            Button("Undo", role: .destructive, action: onConfirmUndo)
                                .accessibilityIdentifier("scoring.undo.confirm")
                            Button("Cancel", role: .cancel, action: onCancelUndo)
                        } message: { preview in
                            Text(undoMessage(preview))
                        }
                }
                if state.allowedActions.contains(.finalize) {
                    Button("Finalize") { confirmsFinal = true }
                        .fontWeight(.semibold)
                        .disabled(!canSubmit)
                        .accessibilityIdentifier("scoring.finalize")
                        .alert("Finalize this match?", isPresented: $confirmsFinal) {
                            Button("Finalize", role: .destructive) { onSubmit(.finalize) }
                                .accessibilityIdentifier("scoring.finalize.confirm")
                            Button("Cancel", role: .cancel) {}
                        } message: {
                            Text(finalizeMessage)
                        }
                }
            }
        }
    }

    private var shooterPicker: some View {
        Menu {
            ForEach(state.participants.all) { team in
                Section(team.displayName) {
                    ForEach(team.players) { player in
                        Button {
                            playerOverride = PlayerOverride(version: state.version, playerId: player.id)
                        } label: {
                            if player.id == selectedPlayer?.id {
                                Label(player.displayName, systemImage: "checkmark")
                            } else {
                                Text(player.displayName)
                            }
                        }
                    }
                }
            }
        } label: {
            LabeledContent("Shooter", value: selectedPlayer?.displayName ?? "Choose player")
        }
        .disabled(!canSubmit)
        .accessibilityIdentifier("scoring.shooter")
    }

    private func scoreButton(_ choice: ScoreButton) -> some View {
        Button {
            if let player = selectedPlayer { onSubmit(choice.action(for: player.id)) }
        } label: {
            Text(choice.title)
                .font(.body.weight(.semibold))
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity, minHeight: 44)
        }
        .buttonStyle(.borderedProminent)
        .tint(choice == .make ? Color.appBrand : Color.appBrandSecondary)
        .disabled(!canSubmit || selectedPlayer == nil)
        .accessibilityHint(selectedPlayer.map { "Records for \($0.displayName)" } ?? "Choose a shooter first")
        .accessibilityIdentifier("scoring.shot.\(choice.rawValue)")
    }

    private var history: some View {
        Section("Scorecard History") {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(historyState.entries, id: \.sequence) { entry in
                    historyRow(entry)
                    Divider()
                }
            }
            if historyState.isLoading {
                ProgressView("Loading history…")
            } else if let error = historyState.errorMessage {
                Text(error).font(.callout).foregroundStyle(.secondary)
                Button("Retry History", action: onLoadMoreHistory)
            } else if historyState.hasMore {
                Button("Load Earlier Actions", action: onLoadMoreHistory)
                    .accessibilityIdentifier("scoring.history.more")
            }
        }
    }

    private func historyRow(_ entry: ScoringHistoryEntry) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(actionTitle(entry.action))
                .font(.subheadline.weight(.semibold))
            Text(historyDetails(entry))
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .padding(.vertical, AppLayout.smallSpacing)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("scoring.history.\(entry.sequence)")
    }

    private func historyDetails(_ entry: ScoringHistoryEntry) -> String {
        var parts = ["#\(entry.sequence)", entry.phase?.title ?? "Scheduled"]
        if let turn = entry.turn { parts.append("Turn \(turn.turnNumber)") }
        if entry.voided { parts.append("Undone") }
        return parts.joined(separator: " · ")
    }

    private var canSubmit: Bool {
        ownsLease && transportState == .ready && state.status != .final
    }

    private var showsShotControls: Bool {
        ownsLease && state.status != .final &&
            (state.allowedActions.contains(.shot) || state.allowedActions.contains(.vom))
    }

    private var selectedPlayer: ScoringPlayer? {
        let id = playerOverride?.version == state.version ? playerOverride?.playerId : state.suggestedPlayerId
        return state.participants.all.lazy.flatMap(\.players).first { $0.id == id }
    }

    private func teamDialog(for selection: TeamSelection) -> Binding<Bool> {
        Binding(
            get: { teamSelection == selection },
            set: { if !$0 { teamSelection = nil } }
        )
    }

    private var finalizeMessage: String {
        let sides = state.participants.all
        if let winner = sides.first(where: { team in
            guard let score = team.score,
                  let other = sides.first(where: { $0.id != team.id })?.score else { return false }
            return score > other
        }) {
            return "\(winner.displayName) wins. Finalizing publishes the official result and releases this device’s scoring lease."
        }
        return "Finalizing publishes the official result and releases this device’s scoring lease."
    }

    private func playerName(_ id: String) -> String {
        state.participants.all.flatMap(\.players).first { $0.id == id }?.displayName ?? "Shooter"
    }

    private func teamName(_ id: String) -> String {
        state.participants.participant(teamId: id)?.displayName ?? "Team"
    }

    private func actionTitle(_ action: ScoringAction) -> String {
        switch action {
        case .start: "Match started"
        case .beginNormal(let id): "Normal play · \(teamName(id))"
        case .shot(let id, let outcome): "\(ScoreButton(outcome: outcome).title) · \(playerName(id))"
        case .vom(let id): "Vom · \(playerName(id))"
        case .enterRedemption(let id): "Redemption · \(teamName(id))"
        case .beginOvertime(let id): "Overtime · \(teamName(id))"
        case .undo(let sequence): "Undid action #\(sequence)"
        case .finalize: "Match finalized"
        }
    }

    private func undoMessage(_ preview: ScoringUndoPreview) -> String {
        var lines = [actionTitle(preview.action), preview.restoredPhase.title]
        lines.append(preview.restoredScores.map { "\(teamName($0.teamId)) \($0.score)" }.joined(separator: " · "))
        if let player = preview.restoredSuggestedPlayerId { lines.append("Next shooter is \(playerName(player))") }
        if let turn = preview.restoredTurn { lines.append("Turn \(turn.turnNumber) · Shot \(turn.shotInTeamTurn)") }
        return lines.joined(separator: "\n")
    }
}

private struct PlayerOverride {
    let version: Int
    let playerId: String
}

private enum TeamSelection: String, CaseIterable, Identifiable {
    case normal, redemption, overtime

    var id: Self { self }

    var title: String {
        switch self {
        case .normal: "Begin Normal Play"
        case .redemption: "Redemption"
        case .overtime: "Overtime"
        }
    }

    var prompt: String {
        self == .redemption ? "Which team is taking redemption shots?" : "Which team shoots first?"
    }

    var kind: ScoringActionKind {
        switch self {
        case .normal: .beginNormal
        case .redemption: .enterRedemption
        case .overtime: .beginOvertime
        }
    }

    func action(for teamId: String) -> ScoringAction {
        switch self {
        case .normal: .beginNormal(teamId: teamId)
        case .redemption: .enterRedemption(teamId: teamId)
        case .overtime: .beginOvertime(teamId: teamId)
        }
    }
}

private enum ScoreButton: String, CaseIterable, Identifiable {
    case make, miss, splashOut, guy, di, tri, vom

    var id: Self { self }

    var title: String {
        switch self {
        case .make: "Make"
        case .miss: "Miss"
        case .splashOut: "Splash-Out"
        case .guy: "Guy"
        case .di: "Di"
        case .tri: "Tri"
        case .vom: "Vom"
        }
    }

    var kind: ScoringActionKind { self == .vom ? .vom : .shot }

    init(outcome: ScoringShotOutcome) {
        switch outcome {
        case .make: self = .make
        case .miss(nil): self = .miss
        case .miss(.splashOut): self = .splashOut
        case .miss(.guy): self = .guy
        case .miss(.di): self = .di
        case .miss(.tri): self = .tri
        }
    }

    func action(for playerId: String) -> ScoringAction {
        switch self {
        case .make: .shot(playerId: playerId, outcome: .make)
        case .miss: .shot(playerId: playerId, outcome: .miss(classification: nil))
        case .splashOut: .shot(playerId: playerId, outcome: .miss(classification: .splashOut))
        case .guy: .shot(playerId: playerId, outcome: .miss(classification: .guy))
        case .di: .shot(playerId: playerId, outcome: .miss(classification: .di))
        case .tri: .shot(playerId: playerId, outcome: .miss(classification: .tri))
        case .vom: .vom(playerId: playerId)
        }
    }
}
