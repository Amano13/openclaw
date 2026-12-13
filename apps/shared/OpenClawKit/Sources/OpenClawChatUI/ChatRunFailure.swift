#if os(iOS)
import OpenClawKit
import SwiftUI

struct ChatRunFailure: Hashable {
    struct Attempt: Hashable {
        let id: UUID
        let runID: String
        let summary: String
        let provider: String?
        let reason: String?

        init?(_ message: OpenClawChatMessage) {
            guard message.role == "custom", message.customType == "run-failed-before-reply",
                  let notice = message.runFailureNotice?.dictionaryValue,
                  let runID = ChatPayloadDecoding.trimmedNonEmptyString(notice["runId"]?.stringValue),
                  let summary = ChatPayloadDecoding.trimmedNonEmptyString(notice["summary"]?.stringValue)
            else { return nil }
            self.id = message.id
            self.runID = runID
            self.summary = summary
            let cause = notice["cause"]?.dictionaryValue
            self.provider = ChatPayloadDecoding.trimmedNonEmptyString(cause?["provider"]?.stringValue)
            self.reason = self.provider == nil ? nil : cause?["failoverReason"]?.stringValue
        }
    }

    let id: UUID
    let timestamp: Double?
    let latest: Attempt
    let summaries: [String]

    var needsSignIn: Bool {
        self.latest.reason == "auth" || self.latest.reason == "auth_permanent"
    }

    var title: String {
        if self.needsSignIn, let provider = self.latest.provider {
            return String(
                format: String(localized: "%@ sign-in failed"),
                ChatModelPickerStore.providerDisplayName(provider))
        }
        switch self.latest.reason {
        case "rate_limit": return String(localized: "Rate limit reached")
        case "billing": return String(localized: "Provider billing problem")
        default:
            if self.summaries.count > 1 {
                return String(format: String(localized: "%lld replies failed"), self.summaries.count)
            }
            return String(localized: "Couldn’t finish this reply")
        }
    }
}

extension ChatTranscriptRow {
    static func groupingRunFailures(_ rows: [Self]) -> [Self] {
        guard let start = rows.firstIndex(where: { $0.workMessage?.runFailureNotice != nil }) else { return rows }
        var result = Array(rows[..<start])
        var attempts: [ChatRunFailure.Attempt] = []
        var seen = Set<String>()
        var timestamp: Double?
        func flush() {
            guard let first = attempts.first, let latest = attempts.last else { return }
            result.append(.runFailure(ChatRunFailure(
                id: first.id, timestamp: timestamp, latest: latest, summaries: attempts.map(\.summary))))
            attempts.removeAll(keepingCapacity: true)
            seen.removeAll(keepingCapacity: true)
        }
        for row in rows[start...] {
            guard case let .message(message) = row, let attempt = ChatRunFailure.Attempt(message) else {
                flush()
                result.append(row)
                continue
            }
            if attempts.isEmpty { timestamp = message.timestamp }
            if seen.insert(attempt.runID).inserted { attempts.append(attempt) }
        }
        flush()
        return result
    }
}

struct ChatRunFailureRow: View {
    let failure: ChatRunFailure
    let viewModel: OpenClawChatViewModel
    @Environment(\.openClawChatComposerPanels) private var panels
    @State private var showsDetails = false
    @State private var canSignIn = false
    @State private var recoverOnDismiss = false

    private var isCurrent: Bool {
        self.panels != nil && self.viewModel.healthOK && !self.viewModel.hasBlockingRunActivity &&
            !self.viewModel.isSending && !self.viewModel.isSubmittingDraft &&
            self.viewModel.transcriptMessages.last?.id == self.failure.latest.id
    }

    private var actionTitle: String? {
        guard self.isCurrent else { return nil }
        if self.failure.needsSignIn { return self.canSignIn ? String(localized: "Sign in") : nil }
        guard ["rate_limit", "billing"].contains(self.failure.latest.reason ?? ""),
              !self.viewModel.composerModelChoicesLocked,
              self.viewModel.modelChoices.contains(where: {
                  !self.viewModel.isCurrentPickerModel($0) && self.viewModel.canSelectModel($0.selectionID)
              }) else { return nil }
        return String(localized: "Change model")
    }

    private func recover() {
        guard self.actionTitle != nil else { return }
        if self.failure.needsSignIn {
            self.panels?.openAccounts()
        } else {
            self.panels?.toggle(.model, composerFocused: false)
        }
    }

    var body: some View {
        HStack(spacing: 12) {
            Button { self.showsDetails = true } label: {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.circle").accessibilityHidden(true)
                    Text(verbatim: self.failure.title)
                        .font(OpenClawChatTypography.body(size: 15, weight: .medium, relativeTo: .subheadline))
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                    Image(systemName: "chevron.forward")
                        .font(OpenClawChatTypography.captionSemiBold)
                        .accessibilityHidden(true)
                }
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Show error details")
            if let title = self.actionTitle {
                Button(action: self.recover) {
                    Text(verbatim: title)
                        .font(OpenClawChatTypography.body(size: 15, weight: .semibold, relativeTo: .subheadline))
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .task(id: self.isCurrent && self.failure.needsSignIn ? self.failure.latest.id : nil) {
            self.canSignIn = false
            guard self.isCurrent, self.failure.needsSignIn else { return }
            let context = await self.viewModel.modelSignInContext()
            guard !Task.isCancelled else { return }
            self.canSignIn = context?.canStartSignIn == true
        }
        .sheet(
            isPresented: self.$showsDetails,
            onDismiss: {
                if self.recoverOnDismiss {
                    self.recoverOnDismiss = false
                    self.recover()
                }
            },
            content: { self.details })
    }

    private var details: some View {
        let text = self.failure.summaries.joined(separator: "\n\n")
        return NavigationStack {
            ScrollView {
                ChatSection(self.failure.summaries.count == 1 ? "Error" : "Errors") {
                    ChatCopyButton(text: text, label: "Copy error", symbolSize: 15).padding(.trailing, -14)
                } content: {
                    Text(verbatim: text)
                        .textSelection(.enabled)
                        .chatReadingText()
                        .chatSectionSurface()
                }
                .padding(20)
                if let title = self.actionTitle {
                    Button {
                        self.recoverOnDismiss = true
                        self.showsDetails = false
                    } label: {
                        Text(verbatim: title).font(OpenClawChatTypography.headline)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(OpenClawChatTheme.prominentFill)
                    .foregroundStyle(OpenClawChatTheme.prominentForeground)
                    .controlSize(.large)
                    .padding(.bottom, 12)
                }
            }
            .navigationTitle(Text(verbatim: self.failure.title))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { OpenClawSheetCloseItem(identifier: "chat-run-failure-close") { self.showsDetails = false } }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Color(uiColor: .systemGroupedBackground))
    }
}
#endif
