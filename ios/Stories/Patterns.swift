import Foundation

struct PatternStep: Identifiable, Codable, Equatable {
    var id = UUID()
    /// 0 = pause (stop), 1-15 = frequency
    var frequency: Int
    var seconds: Double
}

struct Pattern: Identifiable, Codable, Equatable {
    var id = UUID()
    var name: String
    var steps: [PatternStep]
    var loops = true

    var totalSeconds: Double { steps.reduce(0) { $0 + $1.seconds } }
}

struct CustomCommand: Identifiable, Codable, Equatable {
    var id = UUID()
    var name: String
    var uuid5: String
    var uuid6: String
}

struct SavedDevice: Identifiable, Codable, Equatable {
    var id = UUID()
    var name: String
    /// 16 hex digits, e.g. "F9 08 49 C9 C1 A8 C1 D1"
    var idHex: String
}

/// Saved patterns, commands, devices and test results, kept on the phone.
final class Library: ObservableObject {
    static let shared = Library()

    @Published var patterns: [Pattern] {
        didSet {
            save()
            if oldValue.map(\.name) != patterns.map(\.name) {
                PulseShortcuts.updateAppShortcutParameters()
            }
        }
    }
    @Published var customCommands: [CustomCommand] { didSet { save() } }
    @Published var devices: [SavedDevice] { didSet { save() } }
    @Published var activeDeviceID: UUID? { didSet { save() } }
    /// Results from Settings › Test frequencies: true = works, false = doesn't.
    @Published var levelTests: [Int: Bool] { didSet { save() } }

    init() {
        let d = UserDefaults.standard
        patterns = Library.load([Pattern].self, key: "patterns") ?? Library.starterPatterns
        customCommands = Library.load([CustomCommand].self, key: "customCommands") ?? []
        let savedDevices = Library.load([SavedDevice].self, key: "devices") ?? []
        if savedDevices.isEmpty {
            devices = [SavedDevice(name: "My device",
                                   idHex: DeviceProtocol.hexString(DeviceProtocol.defaultHeader))]
        } else {
            devices = savedDevices
        }
        activeDeviceID = d.string(forKey: "activeDeviceID").flatMap { UUID(uuidString: $0) }
        levelTests = Library.load([Int: Bool].self, key: "levelTests") ?? [:]
        save()
    }

    var activeDevice: SavedDevice? {
        devices.first { $0.id == activeDeviceID } ?? devices.first
    }

    /// Levels to offer: 1-7, plus 8-15 that tested as working, plus the
    /// untested ones when "Show untested frequencies" is on.
    func availableLevels(showUntested: Bool) -> [Int] {
        var levels = Array(1...DeviceProtocol.confirmedMax)
        for n in (DeviceProtocol.confirmedMax + 1)...DeviceProtocol.maxCalculated {
            if let worked = levelTests[n] {
                if worked { levels.append(n) }
            } else if showUntested {
                levels.append(n)
            }
        }
        return levels
    }

    private static func load<T: Decodable>(_ type: T.Type, key: String) -> T? {
        guard let data = UserDefaults.standard.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    private func save() {
        let d = UserDefaults.standard
        let e = JSONEncoder()
        d.set(try? e.encode(patterns), forKey: "patterns")
        d.set(try? e.encode(customCommands), forKey: "customCommands")
        d.set(try? e.encode(devices), forKey: "devices")
        d.set(try? e.encode(levelTests), forKey: "levelTests")
        d.set(activeDeviceID?.uuidString, forKey: "activeDeviceID")
        // DeviceProtocol reads the active device ID from here.
        d.set(activeDevice?.idHex, forKey: "activeDeviceHex")
    }

    static let starterPatterns: [Pattern] = [
        Pattern(name: "Climb", steps: (1...7).map { PatternStep(frequency: $0, seconds: 20) }),
        Pattern(name: "Waves", steps: [
            PatternStep(frequency: 1, seconds: 15), PatternStep(frequency: 3, seconds: 15),
            PatternStep(frequency: 5, seconds: 15), PatternStep(frequency: 3, seconds: 15),
        ]),
        Pattern(name: "Tease", steps: [
            PatternStep(frequency: 4, seconds: 8), PatternStep(frequency: 0, seconds: 5),
        ]),
    ]
}

/// Settings for Surprise mode: random levels for random lengths of time.
struct RandomSettings: Equatable {
    var levels: [Int]
    var minSeconds: Double
    var maxSeconds: Double
    var pauses: Bool
}

/// Plays a pattern by sending each step's command on a timer.
/// It looks the pattern up again at every step, so edits apply while it plays.
final class PatternPlayer: ObservableObject {
    static let shared = PatternPlayer()

    @Published private(set) var playingID: UUID?
    @Published private(set) var random: RandomSettings?
    @Published private(set) var stepIndex = 0
    @Published private(set) var currentLevel = 0

    /// Called when a pattern that doesn't loop reaches its end.
    var onFinished: (() -> Void)?

    private var timer: Timer?
    private let library = Library.shared
    private let broadcaster = Broadcaster.shared

    var isPlaying: Bool { playingID != nil || random != nil }

    var playingName: String? {
        if random != nil { return "Surprise" }
        guard let id = playingID else { return nil }
        return library.patterns.first { $0.id == id }?.name
    }

    /// Steps above this are played at this (patterns started by the AI in a chat).
    private var maxLevel: Int?

    func play(_ pattern: Pattern, maxLevel: Int? = nil) {
        guard !pattern.steps.isEmpty else { return }
        halt()
        self.maxLevel = maxLevel
        playingID = pattern.id
        stepIndex = 0
        runStep()
    }

    func playRandom(_ settings: RandomSettings) {
        guard !settings.levels.isEmpty else { return }
        halt()
        maxLevel = nil
        random = settings
        runRandomStep()
    }

    /// Stops the timer without sending anything to the device.
    func halt() {
        timer?.invalidate()
        timer = nil
        playingID = nil
        random = nil
    }

    private func finish() {
        halt()
        broadcaster.send(frequency: 0, label: "Pattern done")
        onFinished?()
    }

    private func runStep() {
        guard let id = playingID,
              let pattern = library.patterns.first(where: { $0.id == id }),
              !pattern.steps.isEmpty else {
            finish()
            return
        }
        if stepIndex >= pattern.steps.count { stepIndex = 0 }
        let step = pattern.steps[stepIndex]
        let level = min(step.frequency, maxLevel ?? DeviceProtocol.maxCalculated)
        currentLevel = level
        let label = level == 0 ? "\(pattern.name) · pause" : "\(pattern.name) · F\(level)"
        broadcaster.send(frequency: level, label: label)

        schedule(after: step.seconds) { [weak self] in
            guard let self, let id = self.playingID,
                  let p = self.library.patterns.first(where: { $0.id == id }) else { return }
            let next = self.stepIndex + 1
            if next < p.steps.count {
                self.stepIndex = next
                self.runStep()
            } else if p.loops {
                self.stepIndex = 0
                self.runStep()
            } else {
                self.finish()
            }
        }
    }

    private func runRandomStep() {
        guard let s = random else { return }
        let level: Int
        if s.pauses && currentLevel != 0 && Int.random(in: 0..<5) == 0 {
            level = 0
        } else {
            let others = s.levels.filter { $0 != currentLevel }
            level = (others.isEmpty ? s.levels : others).randomElement() ?? s.levels[0]
        }
        currentLevel = level
        broadcaster.send(frequency: level, label: level == 0 ? "Surprise · pause" : "Surprise · F\(level)")
        let low = min(s.minSeconds, s.maxSeconds)
        let high = max(s.minSeconds, s.maxSeconds)
        let seconds = Double.random(in: low...high)
        schedule(after: level == 0 ? min(seconds, 6) : seconds) { [weak self] in
            self?.runRandomStep()
        }
    }

    private func schedule(after seconds: Double, _ block: @escaping () -> Void) {
        timer = Timer.scheduledTimer(withTimeInterval: max(seconds, 1.5), repeats: false) { _ in block() }
    }
}

extension Library {
    /// A saved pattern by name, ignoring case (how the AI asks for one).
    func pattern(named name: String) -> Pattern? {
        let wanted = name.trimmingCharacters(in: .whitespaces)
        return patterns.first { $0.name.trimmingCharacters(in: .whitespaces).caseInsensitiveCompare(wanted) == .orderedSame }
    }
}
