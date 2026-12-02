//
//  ScorerSignInView.swift
//  Ruski Report
//

import SwiftUI

struct ScorerSignInView: View {
    @ObservedObject var session: ScorerSessionStore
    @StateObject private var form: ScorerSessionFormModel

    init(session: ScorerSessionStore) {
        self.session = session
        _form = StateObject(
            wrappedValue: ScorerSessionFormModel(session: session)
        )
    }

    var body: some View {
        Form {
            switch session.current {
            case .signedOut:
                Section {
                    Picker("Scoring account", selection: $form.mode) {
                        ForEach(ScorerAuthenticationMode.allCases) { mode in
                            Text(mode.title).tag(mode)
                        }
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("scoring.auth.mode")
                } footer: {
                    Text(
                        "Scoring accounts are separate from public comment accounts."
                    )
                }

                Section(form.mode.title) {
                    if form.mode == .signIn {
                        TextField("Scoring account name", text: $form.loginName)
                            .textContentType(.username)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .accessibilityIdentifier("scoring.auth.loginName")
                    } else {
                        SecureField(
                            "Invitation token",
                            text: $form.invitationToken
                        )
                            .textContentType(.oneTimeCode)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .privacySensitive()
                            .accessibilityIdentifier(
                                "scoring.auth.invitationToken"
                            )
                    }

                    SecureField("Password", text: $form.password)
                        .textContentType(.password)
                        .privacySensitive()
                        .accessibilityIdentifier("scoring.auth.password")

                    failureText

                    Button {
                        Task { await form.submit() }
                    } label: {
                        if session.activity == .authenticating {
                            ProgressView()
                                .frame(maxWidth: .infinity)
                        } else {
                            Text(form.mode.title)
                                .frame(maxWidth: .infinity)
                        }
                    }
                    .disabled(!form.canSubmit)
                    .accessibilityIdentifier("scoring.auth.submit")
                }
            case .signedIn(let details):
                Section("Scoring Account") {
                    Label(
                        details.profile.displayName,
                        systemImage: "checkmark.shield.fill"
                    )
                    .accessibilityIdentifier("scoring.auth.profile")

                    Text(
                        "This scoring account is separate from your public comment account."
                    )
                    .font(.caption)
                    .foregroundStyle(.secondary)

                    failureText

                    Button("Sign Out", role: .destructive) {
                        Task { await form.signOut() }
                    }
                    .disabled(session.activity != .idle)
                    .accessibilityIdentifier("scoring.auth.signOut")
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Color.appGroupedBackground)
        .navigationTitle("Scoring")
        .appInlineNavigationTitle()
        .tint(Color.appBrand)
        .accessibilityIdentifier("scoring.auth.screen")
    }

    @ViewBuilder
    private var failureText: some View {
        if let message = form.errorMessage ??
            session.lastFailure?.errorDescription {
            ScorerAuthenticationErrorText(message: message)
        }
    }
}

private struct ScorerAuthenticationErrorText: View {
    let message: String

    var body: some View {
        Label(message, systemImage: "exclamationmark.circle")
            .font(.caption)
            .foregroundStyle(.red)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("scoring.auth.error")
    }
}
