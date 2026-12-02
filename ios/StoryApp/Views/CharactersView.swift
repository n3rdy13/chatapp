import SwiftUI
import UniformTypeIdentifiers

// One thing the editor sheet can be opened for: a new character, an imported card, or an existing one.
struct EditorItem: Identifiable {
    let id = UUID()
    var characterID: String?
    var draft: CharacterDraft
}

@MainActor
struct CharactersView: View {
    @EnvironmentObject var app: AppState
    @State private var characters: [StoryCharacter] = []
    @State private var editing: EditorItem?
    @State private var openedChat: Chat?
    @State private var importing = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                ForEach(characters) { character in
                    Button {
                        editing = EditorItem(characterID: character.id, draft: CharacterDraft(character))
                    } label: {
                        CharacterRow(character: character)
                    }
                    .foregroundStyle(.primary)
                    .swipeActions(edge: .leading) {
                        Button("Chat") { Task { await startChat(character) } }
                            .tint(.blue)
                    }
                    .swipeActions(edge: .trailing) {
                        Button("Delete", role: .destructive) { Task { await delete(character) } }
                    }
                }
            }
            .overlay {
                if characters.isEmpty {
                    ContentUnavailableView(
                        "No characters yet",
                        systemImage: "person.crop.circle.badge.plus",
                        description: Text("Tap + to make one, or import a character card.")
                    )
                }
            }
            .navigationTitle("Characters")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { AdultLockButton() }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("New character", systemImage: "square.and.pencil") {
                            editing = EditorItem(characterID: nil, draft: CharacterDraft())
                        }
                        Button("Import card (PNG or JSON)", systemImage: "square.and.arrow.down") {
                            importing = true
                        }
                    } label: {
                        Image(systemName: "plus")
                    }
                }
            }
            .navigationDestination(item: $openedChat) { ChatScreen(chat: $0) }
            .sheet(item: $editing) { item in
                CharacterEditor(characterID: item.characterID, draft: item.draft) {
                    Task { await load() }
                }
            }
            .fileImporter(isPresented: $importing, allowedContentTypes: [.png, .json]) { result in
                Task { await handleImport(result) }
            }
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
            characters = try await app.api.characters()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func startChat(_ character: StoryCharacter) async {
        do {
            openedChat = try await app.api.createChat(characterID: character.id)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func delete(_ character: StoryCharacter) async {
        do {
            try await app.api.deleteCharacter(id: character.id)
            await load()
        } catch {
            self.error = error.localizedDescription
        }
    }

    // The imported card opens in the editor so you can review it before anything is saved.
    private func handleImport(_ result: Result<URL, Error>) async {
        do {
            let url = try result.get()
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            let data = try Data(contentsOf: url)
            let card = try await app.api.importCard(data)
            var draft = CharacterDraft()
            draft.name = card.name
            draft.description = card.description
            draft.personality = card.personality
            draft.scenario = card.scenario
            draft.first_message = card.first_message
            draft.example_dialogue = card.example_dialogue
            editing = EditorItem(characterID: nil, draft: draft)
        } catch {
            self.error = error.localizedDescription
        }
    }
}

struct CharacterRow: View {
    let character: StoryCharacter

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(character.name).font(.headline)
                if character.adult { AdultBadge() }
            }
            if !character.description.isEmpty {
                Text(character.description)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
        }
    }
}

@MainActor
struct CharacterEditor: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var speaker: Speaker
    @Environment(\.dismiss) private var dismiss

    let characterID: String?
    @State var draft: CharacterDraft
    let onSaved: () -> Void

    @State private var saving = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("Name") {
                    TextField("Name", text: $draft.name)
                }
                Section("Description") {
                    TextField("Looks, background, how they come across", text: $draft.description, axis: .vertical)
                        .lineLimit(3...10)
                }
                Section("Personality") {
                    TextField("How they think, talk and behave", text: $draft.personality, axis: .vertical)
                        .lineLimit(3...10)
                }
                Section("Setting") {
                    TextField("Where and when the story starts", text: $draft.scenario, axis: .vertical)
                        .lineLimit(2...8)
                }
                Section("Opening message") {
                    TextField("The first thing they say or do", text: $draft.first_message, axis: .vertical)
                        .lineLimit(3...10)
                }
                Section("Example dialogue (optional)") {
                    TextField("A sample of how they talk", text: $draft.example_dialogue, axis: .vertical)
                        .lineLimit(2...8)
                }
                Section("Voice") {
                    Picker("Voice", selection: $draft.voice_id) {
                        Text("Narrator voice").tag(String?.none)
                        ForEach(Speaker.voices) { voice in
                            Text(voice.label).tag(Optional(voice.id))
                        }
                    }
                    Button("Preview") {
                        speaker.speak("Hello, I'm \(draft.name.isEmpty ? "your character" : draft.name).", id: "preview", voiceID: draft.voice_id)
                    }
                }
                Section {
                    Toggle("Adult (18+) character", isOn: $draft.adult)
                        .disabled(!app.adultUnlocked)
                } footer: {
                    Text(app.adultUnlocked
                         ? "Adult characters and their chats stay hidden whenever the adult profile is locked."
                         : "Unlock the adult profile (lock icon on the Characters screen) to make an adult character.")
                }
                if let error {
                    Section { Text(error).foregroundStyle(.red) }
                }
            }
            .navigationTitle(characterID == nil ? "New character" : "Edit character")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { await save() } }
                        .disabled(draft.name.trimmingCharacters(in: .whitespaces).isEmpty || saving)
                }
            }
        }
    }

    private func save() async {
        saving = true
        error = nil
        do {
            if let characterID {
                _ = try await app.api.updateCharacter(id: characterID, draft)
            } else {
                _ = try await app.api.createCharacter(draft)
            }
            onSaved()
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
        saving = false
    }
}
