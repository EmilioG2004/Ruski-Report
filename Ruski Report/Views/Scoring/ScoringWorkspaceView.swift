//
//  ScoringWorkspaceView.swift
//  Ruski Report
//

import SwiftUI

struct ScoringWorkspaceView: View {
    @ObservedObject var session: ScorerSessionStore
    @ObservedObject var workspace: ScoringWorkspaceController

    var body: some View {
        Group {
            switch session.current {
            case .signedOut:
                ScorerSignInView(session: session)
            case .signedIn(let details):
                signedInContent(profile: details.profile)
            }
        }
        .navigationTitle("Live Scoring")
        .appInlineNavigationTitle()
        .toolbar {
            if session.current.isAuthenticated,
               let state = workspace.workspaceState.session?.state,
               state.status == .inProgress, let phase = state.phase {
                ToolbarItem(placement: .principal) {
                    Text(phase.title)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(2)
                        .multilineTextAlignment(.center)
                        .accessibilityLabel("Current mode, \(phase.title)")
                        .accessibilityIdentifier("scoring.currentMode")
                }
            }
        }
    }

    @ViewBuilder
    private func signedInContent(profile: ScorerProfile) -> some View {
        List {
            Section {
                Label(profile.displayName, systemImage: "checkmark.shield.fill")
                    .accessibilityIdentifier("scoring.workspace.profile")
                if workspace.transportState == .reconciling {
                    Label(
                        "Reconnecting — scoring controls are disabled.",
                        systemImage: "wifi.exclamationmark"
                    )
                    .font(.caption)
                    .foregroundStyle(.orange)
                    .accessibilityIdentifier("scoring.workspace.reconnecting")
                }
                if let message = workspace.lastFailure?.errorDescription {
                    Label(message, systemImage: "exclamationmark.circle")
                        .font(.caption)
                        .foregroundStyle(.red)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("scoring.workspace.error")
                }
            } header: {
                Text("Scoring Account")
            }

            workspaceSection
            assignmentsSection
        }
        .refreshable {
            await workspace.refreshAssignments()
            if workspace.workspaceState.session != nil {
                await workspace.reconcileSession()
            }
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("Sign Out", role: .destructive) {
                    Task { await workspace.signOut() }
                }
                .disabled(session.activity != .idle)
                .accessibilityIdentifier("scoring.workspace.signOut")
            }
        }
    }

    @ViewBuilder
    private var workspaceSection: some View {
        switch workspace.workspaceState {
        case .unclaimed:
            EmptyView()
        case .claiming(let assignment):
            Section("Opening Match") {
                HStack {
                    ProgressView()
                    ScoringAssignmentLabel(assignment: assignment)
                }
                .accessibilityIdentifier("scoring.workspace.claiming")
            }
        case .owned(let sessionView):
            Section("Active Match") {
                Label("This device controls scoring.", systemImage: "lock.open.fill")
                    .font(.caption)
                    .foregroundStyle(.green)
                    .accessibilityIdentifier("scoring.workspace.owned")
            }
            scorecard(state: sessionView.state, ownsLease: true)
            Section {
                Button("Release Match", role: .destructive) {
                    Task { await workspace.release() }
                }
                .disabled(workspace.transportState != .ready)
                .accessibilityIdentifier("scoring.workspace.release")
            }
        case .readOnly(let context):
            Section("Read-Only Match") {
                if context.session == nil, let assignment = context.assignment {
                    ScoringAssignmentLabel(assignment: assignment)
                }
                Label(context.reason.title, systemImage: "lock.fill")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("scoring.workspace.readOnly")
                Button("Check Again") {
                    Task {
                        if context.session != nil {
                            await workspace.reconcileSession()
                        } else {
                            await workspace.refreshAssignments()
                        }
                    }
                }
                .accessibilityIdentifier("scoring.workspace.retry")
            }
            if let state = context.session?.state {
                scorecard(state: state, ownsLease: false)
            }
        case .released:
            Section {
                Label("Match released.", systemImage: "checkmark.circle")
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("scoring.workspace.released")
            }
        }
    }

    private func scorecard(
        state: ScoringMatchState,
        ownsLease: Bool
    ) -> some View {
        ScoringScorecardView(
            state: state,
            ownsLease: ownsLease,
            transportState: workspace.transportState,
            historyState: workspace.historyState,
            undoPreview: workspace.undoPreview,
            errorMessage: workspace.commandFailure?.errorDescription,
            onSubmit: { action in
                Task { await workspace.submit(action) }
            },
            onLoadMoreHistory: {
                Task { await workspace.loadMoreHistory() }
            },
            onRequestUndo: {
                Task { await workspace.requestUndoPreview() }
            },
            onConfirmUndo: {
                Task { await workspace.confirmUndo() }
            },
            onCancelUndo: {
                workspace.cancelUndo()
            },
            onRetry: {
                Task {
                    if workspace.hasPendingCommand {
                        await workspace.retryPendingCommand()
                    } else {
                        await workspace.reconcileSession()
                    }
                }
            }
        )
        .task(id: "\(state.sessionId)-\(state.version)") {
            if !workspace.historyState.hasLoaded {
                await workspace.loadMoreHistory()
            }
        }
    }

    @ViewBuilder
    private var assignmentsSection: some View {
        switch workspace.assignmentListState {
        case .idle, .loading:
            Section("Assigned Matches") {
                HStack {
                    Spacer()
                    ProgressView()
                    Spacer()
                }
                .accessibilityIdentifier("scoring.assignments.loading")
            }
        case .failed(let message):
            Section("Assigned Matches") {
                ContentUnavailableView {
                    Label("Assignments Unavailable", systemImage: "wifi.slash")
                } description: {
                    Text(message)
                } actions: {
                    Button("Try Again") {
                        Task { await workspace.refreshAssignments() }
                    }
                }
            }
        case .loaded(let assignments):
            Section("Assigned Matches") {
                if assignments.isEmpty {
                    ContentUnavailableView(
                        "No Assigned Matches",
                        systemImage: "sportscourt",
                        description: Text(
                            "An administrator can assign a match to this scoring account."
                        )
                    )
                    .accessibilityIdentifier("scoring.assignments.empty")
                } else {
                    ForEach(assignments) { assignment in
                        Button {
                            Task { await workspace.select(assignment) }
                        } label: {
                            HStack {
                                ScoringAssignmentLabel(assignment: assignment)
                                Spacer()
                                Text(assignment.ownership.title)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(
                                        assignment.ownership == .busy ?
                                            Color.secondary : Color.accentColor
                                    )
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(
                            workspace.transportState == .loading ||
                            workspace.transportState == .submitting
                        )
                        .accessibilityIdentifier(
                            "scoring.assignment.\(assignment.matchId)"
                        )
                    }
                }
            }
        }
    }
}

private struct ScoringAssignmentLabel: View {
    let assignment: ScoringAssignment

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(assignment.tournamentName)
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(
                "\(assignment.participants.first.displayName) vs. " +
                    assignment.participants.second.displayName
            )
                .font(.body.weight(.semibold))
                .foregroundStyle(.primary)
            HStack(spacing: 8) {
                Text(assignment.status.title)
                if let phase = assignment.phase {
                    Text(phase.title)
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        }
    }
}
