import SwiftUI

#if os(iOS)
/// A user message that hasn't been confirmed yet.
struct ChatUserSendPresentation {
    enum Phase: Equatable {
        /// Leaving the device (saved, sending, or waiting for history to confirm it): dimmed, no time.
        case sending
        /// Saved but held behind a running reply or a closed connection: dimmed, "Queued".
        case queued
        /// Uploading its attachments right now.
        case uploading
        case notSent
        case deliveryUnknown
    }

    let phase: Phase
    let actions: ChatOutboxMessageActions?

    init(phase: Phase) {
        self.phase = phase
        self.actions = nil
    }

    /// Nil once the outbox has confirmed the message (or never held it).
    @MainActor
    init?(message: OpenClawChatMessage, viewModel: OpenClawChatViewModel, onEdit: @escaping () -> Void = {}) {
        if viewModel.optimisticSendMessageID == message.id {
            // Shown at the Send tap while the send is checked, prepared and saved.
            self.phase = message.content.contains(where: \.isInlineAttachment) ? .uploading : .sending
            self.actions = nil
            return
        }
        guard let state = viewModel.outboxState(for: message.id) else { return nil }
        let pending: Phase = viewModel.outboxSendContextByMessageID[message.id]?
            .waitsForReply == true ? .queued : .sending
        switch state {
        case .queued:
            self.phase = viewModel.healthOK ? pending : .queued
        case .sending:
            self.phase = viewModel.healthOK && message.content.contains(where: \.isInlineAttachment)
                ? .uploading : pending
        case .confirming:
            self.phase = pending
        case let .failed(reason):
            self.phase = reason == OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError
                ? .deliveryUnknown : .notSent
        }
        self.actions = state.isFailed ? ChatOutboxMessageActions(
            viewModel: viewModel, messageID: message.id, state: state, onEdit: onEdit) : nil
    }

    var isPending: Bool {
        self.phase == .sending || self.phase == .queued || self.phase == .uploading
    }
}

/// Only actionable delivery states need a line below the bubble.
struct ChatUserMessageStatus: View {
    let send: ChatUserSendPresentation

    init?(send: ChatUserSendPresentation?) {
        guard let send, send.phase != .sending, send.phase != .uploading else { return nil }
        self.send = send
    }

    var body: some View {
        switch self.send.phase {
        case .sending, .uploading:
            EmptyView()
        case .queued:
            Text("Queued")
                .font(OpenClawChatTypography.caption2)
                .foregroundStyle(.secondary)
        case .notSent, .deliveryUnknown:
            Menu {
                self.send.actions
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "exclamationmark.circle")
                        .accessibilityHidden(true)
                    if self.send.phase == .notSent {
                        Text("Not sent")
                    } else {
                        Text("May not have sent")
                    }
                }
                .font(OpenClawChatTypography.footnoteSemiBold)
                .foregroundStyle(.primary)
                .padding(.vertical, 16)
                .contentShape(Rectangle())
                .padding(.vertical, -16)
            }
            .buttonStyle(.plain)
            .menuOrder(.fixed)
        }
    }
}

/// An attachment on its way out. The ring covers transfer and message admission.
struct ChatAttachmentSendOverlay: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let send: ChatUserSendPresentation
    @State private var spins = false

    var body: some View {
        switch self.send.phase {
        case .uploading:
            Circle()
                .trim(from: 0, to: 0.28)
                .stroke(Color.white, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                .frame(width: 18, height: 18)
                .rotationEffect(.degrees(self.spins ? 360 : 0))
                .padding(7)
                .background(Circle().fill(Color.black.opacity(0.45)))
                .onAppear {
                    guard !self.reduceMotion else { return }
                    withAnimation(.linear(duration: 0.9).repeatForever(autoreverses: false)) { self.spins = true }
                }
                .accessibilityElement()
                .accessibilityLabel(Text("Uploading"))
        case .sending, .queued, .notSent, .deliveryUnknown:
            EmptyView()
        }
    }
}
#endif
