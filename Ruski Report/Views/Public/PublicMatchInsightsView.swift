//
//  PublicMatchInsightsView.swift
//  Ruski Report
//

import SwiftUI

/// Every row is rebuilt from the same published match as the score header.
struct PublicMatchInsightsView: View {
    let detail: PublicMatchDetail

    var body: some View {
        let insights = PublicMatchInsights(detail: detail)
        if hasScorecard || detail.matchupHistory != nil {
            MatchSectionView(title: "Shooting", systemImage: "scope") {
                ForEach(detail.summary.participants, id: \.side) { participant in
                    if participant.side == 2 { Divider() }
                    let team = participant.team
                    shooting(
                        team: team,
                        current: insights.shooting[team.id],
                        history: detail.matchupHistory?.first { $0.teamId == team.id }
                    )
                }
                if detail.matchupHistory != nil {
                    Text("History covers other completed games with the same lineup in this tournament.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        if hasScorecard, let flow = insights.flow {
            gameFlow(flow)
        }
    }

    private var hasScorecard: Bool {
        let summary = detail.summary
        return (summary.status == .inProgress && summary.scoreAvailability == .partial) ||
            (summary.status == .final && summary.scoreAvailability == .complete)
    }

    private func shooting(
        team: PublicTeamIdentity,
        current: PublicMatchInsights.Shooting?,
        history: PublicMatchupHistory?
    ) -> some View {
        VStack(alignment: .leading, spacing: AppLayout.smallSpacing) {
            if hasScorecard, let current, current.attempts > 0 {
                let rate = Double(current.makes) / Double(current.attempts)
                comparison(team.name, value: PublicDisplayValueFormatter.percentage(rate))
                    .font(.headline)
                ProgressView(value: rate)
                    .tint(Color.appBrand)
                    .accessibilityHidden(true)
                Text(shotCount(current.makes, current.attempts))
                    .font(.subheadline.monospacedDigit())
            } else {
                Text(team.name).font(.headline)
                if hasScorecard {
                    Text(current == nil ? "Shooting unavailable" : "No attempts")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }
            if detail.matchupHistory != nil {
                Text(historyLine(history))
                    .font(hasScorecard ? .caption : .subheadline)
                    .monospacedDigit()
                    .foregroundStyle(hasScorecard ? .secondary : .primary)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("match.public.shooting.\(team.id)")
    }

    private func shotCount(_ makes: Int, _ attempts: Int) -> String {
        attempts == 1 ? "\(makes) of 1 attempt" : "\(makes) of \(attempts) attempts"
    }

    private func historyLine(_ history: PublicMatchupHistory?) -> String {
        guard let history else { return "History unavailable" }
        guard history.games > 0 else { return "No other recorded games" }
        let games = history.games == 1 ? "1 other game" : "\(history.games) other games"
        guard history.attempts > 0 else { return "\(games) · No attempts" }
        let rate = Double(history.makes) / Double(history.attempts)
        let percent = PublicDisplayValueFormatter.percentage(rate)
        return "\(games) · \(percent) (\(shotCount(history.makes, history.attempts)))"
    }

    private func gameFlow(_ flow: PublicMatchInsights.Flow) -> some View {
        MatchSectionView(title: "Game flow", systemImage: "chart.xyaxis.line") {
            comparison("Lead changes", value: String(flow.leadChanges))
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("match.public.leadChanges")
            Divider()
            VStack(alignment: .leading, spacing: AppLayout.smallSpacing) {
                Text("Longest scoring runs").font(.headline)
                ForEach(detail.summary.participants, id: \.side) { participant in
                    if let run = flow.longestRuns[participant.team.id] {
                        comparison(participant.team.name, value: cups(run))
                    }
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("match.public.longestRuns")
            if detail.summary.status == .final,
               let winner = detail.summary.winner,
               let deficit = flow.deficitOvercome {
                Divider()
                VStack(alignment: .leading, spacing: AppLayout.smallSpacing) {
                    Text("Largest deficit overcome").font(.headline)
                    comparison(winner.name, value: deficit == 0 ? "Never trailed" : cups(deficit))
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("match.public.deficitOvercome")
            }
        }
        .font(.subheadline)
    }

    private func cups(_ count: Int) -> String {
        count == 1 ? "1 cup" : "\(count) cups"
    }

    private func comparison(_ title: String, value: String) -> some View {
        let amount = Text(value).bold().monospacedDigit().foregroundStyle(Color.appBrand)
        return ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline) {
                Text(title).fixedSize()
                Spacer(minLength: AppLayout.smallSpacing)
                amount.fixedSize()
            }
            VStack(alignment: .leading, spacing: AppLayout.microSpacing) {
                Text(title)
                amount
            }
            .fixedSize(horizontal: false, vertical: true)
        }
    }
}
