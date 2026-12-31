//
//  PublicBracketPathsView.swift
//  Ruski Report
//

import SwiftUI

struct PublicBracketPathsView: View {
    let paths: PublicBracketPaths
    @State private var showingPaths = false

    var body: some View {
        Button { showingPaths = true } label: {
            Label("Explore team paths", systemImage: "point.3.connected.trianglepath.dotted")
                .font(.subheadline.weight(.semibold))
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, minHeight: 32)
        }
        .tint(Color.appBrand)
        .buttonStyle(.bordered)
        .accessibilityIdentifier("tournament.paths.open")
        .sheet(isPresented: $showingPaths) {
            TeamPathSheet(paths: paths)
        }
    }
}

private struct TeamPathSheet: View {
    let paths: PublicBracketPaths
    @Environment(\.dismiss) private var dismiss
    @State private var selection: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                if let team = paths.teams.first(where: { $0.id == selection }) ?? paths.teams.first {
                    VStack(alignment: .leading, spacing: AppLayout.standardSpacing) {
                        teamPicker(team)
                        AppSurface {
                            let steps = paths.path(for: team.id)
                            ForEach(steps) { step in
                                if step.id != steps.first?.id { Divider() }
                                PathRoundRow(step: step)
                            }
                        }
                        Text(verbatim: "Official bracket · Projection v\(paths.projection.version)")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                    .padding(AppLayout.pagePadding)
                }
            }
            .background(Color.appGroupedBackground.ignoresSafeArea())
            .navigationTitle("Team path")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("tournament.paths.done")
                }
            }
        }
    }

    private func teamPicker(_ selected: PublicBracketPaths.Team) -> some View {
        Menu {
            ForEach(paths.teams) { team in
                Button {
                    selection = team.id
                } label: {
                    if team.id == selected.id {
                        Label(team.label, systemImage: "checkmark")
                    } else {
                        Text(team.label)
                    }
                }
                .accessibilityIdentifier("tournament.paths.team.\(team.id)")
            }
        } label: {
            HStack(spacing: AppLayout.standardSpacing) {
                TeamMonogramView(name: selected.name, onBrand: true)
                VStack(alignment: .leading, spacing: AppLayout.microSpacing) {
                    Text("Choose a team")
                        .font(.caption.weight(.medium))
                    Text(selected.label)
                        .font(.headline)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.up.chevron.down")
            }
            .foregroundStyle(Color.appOnBrand)
            .padding(AppLayout.surfacePadding)
            .background(Color.appBrandGradient)
            .clipShape(RoundedRectangle(cornerRadius: AppLayout.surfaceRadius))
        }
        .accessibilityLabel("Choose a team, \(selected.label)")
        .accessibilityIdentifier("tournament.paths.choose")
    }
}

private struct PathRoundRow: View {
    let step: PublicBracketPaths.Step

    var body: some View {
        VStack(alignment: .leading, spacing: AppLayout.smallSpacing) {
            Text("\(step.round) · Game \(step.position)")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
            Label(status.title, systemImage: status.icon)
                .font(.headline)
                .foregroundStyle(status.color)
            if step.corrected {
                Text("Updated after correction")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
            }
            if !step.opponents.isEmpty || step.hasUnknownOpponent {
                Text(opponentTitle)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                    .padding(.top, AppLayout.microSpacing)
                ForEach(step.opponents) { team in
                    Text(team.label)
                        .font(.subheadline.weight(.semibold))
                }
                if step.hasUnknownOpponent {
                    Text("To be determined").font(.subheadline)
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("tournament.paths.round.\(step.id)")
    }

    private var opponentTitle: String {
        if step.opponents.count > 1 || (!step.opponents.isEmpty && step.hasUnknownOpponent) {
            return "Possible opponents"
        }
        return step.state == .conditional ? "Possible opponent" : "Opponent"
    }

    private var status: (title: String, icon: String, color: Color) {
        switch step.state {
        case .bye: ("Bye · Advances", "arrow.right.circle.fill", .appBrand)
        case .won: (step.forfeit ? "Won by forfeit" : "Won", "checkmark.circle.fill", .appFinal)
        case .lost: (step.forfeit ? "Forfeited" : "Eliminated", "minus.circle", .primary)
        case .live: ("Live now", "dot.radiowaves.left.and.right", .appLive)
        case .postponed: ("Postponed", "calendar", .secondary)
        case .cancelled: ("Cancelled", "xmark.circle", .secondary)
        case .scheduled: ("Next matchup", "calendar", .appBrand)
        case .waiting: ("Awaiting opponent", "clock", .appBrand)
        case .conditional: ("If they advance", "arrow.turn.down.right", .secondary)
        }
    }
}
