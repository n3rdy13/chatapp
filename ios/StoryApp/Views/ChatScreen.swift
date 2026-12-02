import SwiftUI

@MainActor
struct ChatScreen: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var speaker: Speaker
    @Environment(\.dismiss) private var dismiss
    @AppStorage("autoRead") private var autoRead = false

    let chat: Chat
    @State private var character: StoryCharacter?
    @State private var messages: [Message] = []
    @State private var input = ""
    @State private var sending = false
    @State private var editingFrom: Message?
    @State private var error: String?

    private let streamingID = "streaming"

    private var trimmedInput: String {
        input.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 16) {
                        ForEach(messages) { message in
                            MessageBubble(
                                message: message,
                                speaking: speaker.speakingID == message.id,
                                busy: sending,
                                onSpeak: { toggleSpeak(message) },
                                onRegenerate: { Task { await regenerate(message) } },
                                onEdit: { beginEdit(message) },
                                onBranch: { step in Task { await switchBranch(message, step) } }
                            )
                            .id(message.id)
                        }
                    }
                    .padding()
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: messages.count) { _, _ in scrollToEnd(proxy) }
                .onChange(of: messages.last?.content) { _, _ in scrollToEnd(proxy) }
            }

            inputBar
        }
        .navigationTitle(chat.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    autoRead.toggle()
                    if !autoRead { speaker.stop() }
                } label: {
                    Image(systemName: autoRead ? "speaker.wave.2.fill" : "speaker.slash")
                }
                .accessibilityLabel(autoRead ? "Turn off auto-read" : "Turn on auto-read")
            }
        }
        .task { await load() }
        .onChange(of: app.adultUnlocked) { _, unlocked in
            // Locking while an adult chat is open clears it from the screen right away.
            if chat.adult && !unlocked {
                messages = []
                speaker.stop()
                dismiss()
            }
        }
        .onDisappear { speaker.stop() }
        .alert("Something went wrong", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {
            Button("OK") { error = nil }
        } message: {
            Text(error ?? "")
        }
    }

    private var inputBar: some View {
        VStack(spacing: 8) {
            if editingFrom != nil {
                HStack {
                    Text("Editing an earlier message. The original stays as another branch.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button("Cancel") {
                        editingFrom = nil
                        input = ""
                    }
                    .font(.footnote)
                }
            }
            HStack(alignment: .bottom, spacing: 8) {
                TextField("Say something…", text: $input, axis: .vertical)
                    .lineLimit(1...6)
                    .textFieldStyle(.roundedBorder)
                Button {
                    Task { await send() }
                } label: {
                    Image(systemName: "arrow.up.circle.fill").font(.title)
                }
                .disabled(trimmedInput.isEmpty || sending)
                .accessibilityLabel("Send")
            }
        }
        .padding(.horizontal)
        .padding(.vertical, 8)
        .background(.bar)
    }

    private func scrollToEnd(_ proxy: ScrollViewProxy) {
        if let last = messages.last {
            proxy.scrollTo(last.id, anchor: .bottom)
        }
    }

    // ---- loading ----

    private func load() async {
        do {
            character = try await app.api.character(id: chat.character_id)
            messages = try await app.api.chatDetail(id: chat.id).messages
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func reload() async {
        if let detail = try? await app.api.chatDetail(id: chat.id) {
            messages = detail.messages
        }
    }

    // ---- sending ----

    private func beginEdit(_ message: Message) {
        editingFrom = message
        input = message.content
    }

    private func send() async {
        let text = trimmedInput
        guard !text.isEmpty, !sending else { return }
        sending = true
        input = ""
        let editing = editingFrom
        editingFrom = nil

        // Show your message and an empty reply right away; the reply fills in as it streams.
        if let editing, let index = messages.firstIndex(where: { $0.id == editing.id }) {
            messages = Array(messages[..<index])
        }
        messages.append(Message(id: "local-user", parent_id: nil, role: "user", content: text))
        messages.append(Message(id: streamingID, parent_id: nil, role: "assistant", content: ""))

        let body: any Encodable
        if let editing {
            body = SendBranchBody(content: text, parentId: editing.parent_id, stream: true)
        } else {
            body = SendBody(content: text, stream: true)
        }

        do {
            _ = try await app.api.stream("chats/\(chat.id)/messages", body: body) { piece in
                appendToStreaming(piece)
            }
            await reload()
            readLastReplyIfWanted()
        } catch {
            self.error = error.localizedDescription
            await reload()
        }
        sending = false
    }

    private func regenerate(_ message: Message) async {
        guard !sending, message.role == "assistant",
              let index = messages.firstIndex(where: { $0.id == message.id }) else { return }
        sending = true
        messages = Array(messages[..<index])
        messages.append(Message(id: streamingID, parent_id: nil, role: "assistant", content: ""))
        do {
            _ = try await app.api.stream(
                "chats/\(chat.id)/regenerate",
                body: RegenBody(messageId: message.id, stream: true)
            ) { piece in
                appendToStreaming(piece)
            }
            await reload()
            readLastReplyIfWanted()
        } catch {
            self.error = error.localizedDescription
            await reload()
        }
        sending = false
    }

    private func appendToStreaming(_ piece: String) {
        if let index = messages.firstIndex(where: { $0.id == streamingID }) {
            messages[index].content += piece
        }
    }

    // ---- branches ----

    // step is -1 for the previous alternative, +1 for the next.
    private func switchBranch(_ message: Message, _ step: Int) async {
        do {
            let siblings = try await app.api.siblings(of: message.id)
            guard let current = siblings.firstIndex(where: { $0.id == message.id }) else { return }
            let target = current + step
            guard siblings.indices.contains(target) else { return }
            try await app.api.setBranch(chatID: chat.id, messageID: siblings[target].id)
            await reload()
        } catch {
            self.error = error.localizedDescription
        }
    }

    // ---- reading aloud ----

    private func toggleSpeak(_ message: Message) {
        if speaker.speakingID == message.id {
            speaker.stop()
        } else {
            let voice = message.role == "assistant" ? character?.voice_id : nil
            speaker.speak(message.content, id: message.id, voiceID: voice)
        }
    }

    private func readLastReplyIfWanted() {
        guard autoRead, let last = messages.last, last.role == "assistant" else { return }
        speaker.speak(last.content, id: last.id, voiceID: character?.voice_id)
    }
}

struct MessageBubble: View {
    let message: Message
    let speaking: Bool
    let busy: Bool
    let onSpeak: () -> Void
    let onRegenerate: () -> Void
    let onEdit: () -> Void
    let onBranch: (Int) -> Void

    private var isUser: Bool { message.role == "user" }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            SelectableText(text: message.content.isEmpty ? "…" : message.content)
                .padding(12)
                .background(
                    isUser ? Color.accentColor.opacity(0.18) : Color(.secondarySystemBackground),
                    in: RoundedRectangle(cornerRadius: 14)
                )

            HStack(spacing: 18) {
                Button(action: onSpeak) {
                    Image(systemName: speaking ? "stop.circle.fill" : "speaker.wave.2")
                }
                .accessibilityLabel(speaking ? "Stop reading" : "Read aloud")

                if let count = message.branch_count, count > 1, let index = message.branch_index {
                    HStack(spacing: 6) {
                        Button { onBranch(-1) } label: { Image(systemName: "chevron.left") }
                            .disabled(busy || index == 0)
                            .accessibilityLabel("Previous version")
                        Text("\(index + 1)/\(count)").font(.caption).monospacedDigit()
                        Button { onBranch(1) } label: { Image(systemName: "chevron.right") }
                            .disabled(busy || index == count - 1)
                            .accessibilityLabel("Next version")
                    }
                }

                if isUser {
                    Button(action: onEdit) { Image(systemName: "pencil") }
                        .disabled(busy)
                        .accessibilityLabel("Edit and resend")
                } else {
                    Button(action: onRegenerate) { Image(systemName: "arrow.clockwise") }
                        .disabled(busy)
                        .accessibilityLabel("Try again")
                }
            }
            .font(.subheadline)
            .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: isUser ? .trailing : .leading)
    }
}
