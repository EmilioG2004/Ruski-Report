//
//  ScorerSessionFormModel.swift
//  Ruski Report
//

import Combine
import Foundation

@MainActor
final class ScorerSessionFormModel: ObservableObject {
    @Published var mode = ScorerAuthenticationMode.signIn {
        didSet {
            errorMessage = nil
            if mode == .signIn {
                invitationToken = ""
            }
        }
    }
    @Published var loginName = ""
    @Published var invitationToken = ""
    @Published var password = ""
    @Published private(set) var errorMessage: String?

    private let session: ScorerSessionStore

    init(session: ScorerSessionStore) {
        self.session = session
    }

    var canSubmit: Bool {
        guard session.activity == .idle, !password.isEmpty else {
            return false
        }
        switch mode {
        case .signIn:
            return !loginName.trimmingCharacters(
                in: .whitespacesAndNewlines
            ).isEmpty
        case .activate:
            return !invitationToken.trimmingCharacters(
                in: .whitespacesAndNewlines
            ).isEmpty
        }
    }

    func submit() async -> Bool {
        guard canSubmit else {
            return false
        }
        errorMessage = nil

        do {
            switch mode {
            case .signIn:
                try await session.signIn(
                    loginName: loginName.trimmingCharacters(
                        in: .whitespacesAndNewlines
                    ),
                    password: password
                )
            case .activate:
                try await session.activate(
                    invitationToken: invitationToken.trimmingCharacters(
                        in: .whitespacesAndNewlines
                    ),
                    password: password
                )
            }
            password = ""
            invitationToken = ""
            return true
        } catch let failure as ScorerAuthenticationFailure {
            errorMessage = failure.errorDescription
            password = ""
            return false
        } catch {
            errorMessage = ScorerAuthenticationFailure.serviceUnavailable
                .errorDescription
            password = ""
            return false
        }
    }

    func signOut() async {
        errorMessage = nil
        do {
            try await session.signOut()
            loginName = ""
            invitationToken = ""
            password = ""
        } catch let failure as ScorerAuthenticationFailure {
            errorMessage = failure.errorDescription
        } catch {
            errorMessage = ScorerAuthenticationFailure.serviceUnavailable
                .errorDescription
        }
    }
}
