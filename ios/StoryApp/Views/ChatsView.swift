import SwiftUI

@MainActor
struct ChatsView: View {
    @EnvironmentObject var app: AppState
    @State private var chats: [Chat] = []
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List(chats) { chat in
                NavigationLink(value: chat) {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(chat.title).font(.headline)
                            if chat.adult { AdultBadge() }
                        }
                        if let name = chat.character_name {
                            Text(name).font(.subheadline).foregroundStyle(.secondary)
                        }
                    }
                }
            }
            .overlay {
                if chats.isEmpty {
                    ContentUnavailableView(
                        "No chats yet",
                        systemImage: "bubble.left",
                        description: Text("Swipe right on a character to start one.")
                    )
                }
            }
            .navigationTitle("Chats")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { AdultLockButton() }
            }
            .navigationDestination(for: Chat.self) { ChatScreen(chat: $0) }
            .task(id: app.adultUnlocked) { await load() }
            .refreshable { await load() }
            .alert("Something went wrong", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {
                Button("OK") { error = nil }
            } message: {
                Text(error ?? "")
            }
        }
    }

    private func load() async {
        do {
            chats = try await app.api.chats()
        } catch {
            self.error = error.localizedDescription
        }
    }
}
