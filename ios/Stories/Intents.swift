import AppIntents

struct PatternEntity: AppEntity {
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Pattern"
    static var defaultQuery = PatternQuery()

    var id: UUID
    var name: String

    var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(title: "\(name)")
    }

    init(id: UUID, name: String) {
        self.id = id
        self.name = name
    }

    init(_ pattern: Pattern) {
        self.init(id: pattern.id, name: pattern.name)
    }
}

struct PatternQuery: EntityQuery {
    func entities(for identifiers: [PatternEntity.ID]) async throws -> [PatternEntity] {
        await MainActor.run {
            Library.shared.patterns
                .filter { identifiers.contains($0.id) }
                .map { PatternEntity($0) }
        }
    }

    func suggestedEntities() async throws -> [PatternEntity] {
        await MainActor.run {
            Library.shared.patterns.map { PatternEntity($0) }
        }
    }
}

/// Siri and Shortcuts can't send these broadcasts from the background,
/// so every intent opens the app first.
struct StartPatternIntent: AppIntent {
    static var title: LocalizedStringResource = "Start Pattern"
    static var description = IntentDescription("Opens Stories and plays one of your patterns.")
    static var openAppWhenRun = true

    @Parameter(title: "Pattern")
    var pattern: PatternEntity

    @MainActor
    func perform() async throws -> some IntentResult {
        if let saved = Library.shared.patterns.first(where: { $0.id == pattern.id }) {
            Remote.shared.play(saved)
        }
        return .result()
    }
}

struct SetLevelIntent: AppIntent {
    static var title: LocalizedStringResource = "Set Level"
    static var description = IntentDescription("Opens Stories and runs the device at a level from 1 to 7, or a higher level you've tested.")
    static var openAppWhenRun = true

    @Parameter(title: "Level", default: 1, inclusiveRange: (1, 15))
    var level: Int

    @MainActor
    func perform() async throws -> some IntentResult {
        let showUntested = UserDefaults.standard.bool(forKey: "showExperimental")
        let allowed = Library.shared.availableLevels(showUntested: showUntested)
        if allowed.contains(level) {
            Remote.shared.setLevel(level)
        }
        return .result()
    }
}

struct StopDeviceIntent: AppIntent {
    static var title: LocalizedStringResource = "Stop Device"
    static var description = IntentDescription("Opens Stories and stops the device.")
    static var openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        Remote.shared.stop()
        return .result()
    }
}

struct PulseShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: StartPatternIntent(), phrases: [
            "Start \(\.$pattern) in \(.applicationName)",
            "Play \(\.$pattern) in \(.applicationName)",
        ])
        AppShortcut(intent: StopDeviceIntent(), phrases: [
            "Stop \(.applicationName)",
            "Stop the device in \(.applicationName)",
        ])
        AppShortcut(intent: SetLevelIntent(), phrases: [
            "Set level in \(.applicationName)",
        ])
    }
}
