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
}

struct CustomCommand: Identifiable, Codable, Equatable {
    var id = UUID()
    var name: String
    var uuid5: String
    var uuid6: String
}

/// Saved patterns and hand-entered commands, kept on the phone.
final class Library: ObservableObject {
    @Published var patterns: [Pattern] { didSet { save() } }
    @Published var customCommands: [CustomCommand] { didSet { save() } }

    init() {
        let d = UserDefaults.standard
        if let data = d.data(forKey: "patterns"),
           let p = try? JSONDecoder().decode([Pattern].self, from: data) {
            patterns = p
        } else {
            patterns = Library.starterPatterns
        }
        if let data = d.data(forKey: "customCommands"),
           let c = try? JSONDecoder().decode([CustomCommand].self, from: data) {
            customCommands = c
        } else {
            customCommands = []
        }
    }

    private func save() {
        let d = UserDefaults.standard
        d.set(try? JSONEncoder().encode(patterns), forKey: "patterns")
        d.set(try? JSONEncoder().encode(customCommands), forKey: "customCommands")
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

extension Library {
    /// A saved pattern by name, ignoring case (how the AI asks for one).
    func pattern(named name: String) -> Pattern? {
        let wanted = name.trimmingCharacters(in: .whitespaces)
        return patterns.first { $0.name.trimmingCharacters(in: .whitespaces).caseInsensitiveCompare(wanted) == .orderedSame }
    }
}

/// Plays a pattern by sending each step's command on a timer.
final class PatternPlayer: ObservableObject {
    @Published private(set) var playing: Pattern?
    @Published private(set) var stepIndex = 0

    private var timer: Timer?
    private weak var broadcaster: Broadcaster?
    /// Steps above this are played at this (the AI may only use the tested frequencies).
    private var maxFrequency = DeviceProtocol.maxCalculated

    func play(_ pattern: Pattern, using broadcaster: Broadcaster, maxFrequency: Int = DeviceProtocol.maxCalculated) {
        guard !pattern.steps.isEmpty else { return }
        stop(sendStop: false)
        self.broadcaster = broadcaster
        self.maxFrequency = maxFrequency
        playing = pattern
        stepIndex = 0
        runStep()
    }

    func stop(sendStop: Bool = true) {
        timer?.invalidate()
        timer = nil
        if playing != nil, sendStop { broadcaster?.send(frequency: 0, label: "Stop") }
        playing = nil
    }

    private func runStep() {
        guard let pattern = playing, let broadcaster else { return }
        let step = pattern.steps[stepIndex]
        let frequency = min(step.frequency, maxFrequency)
        let label = frequency == 0 ? "Pause" : "\(pattern.name) · F\(frequency)"
        broadcaster.send(frequency: frequency, label: label)

        timer = Timer.scheduledTimer(withTimeInterval: max(step.seconds, 1.5), repeats: false) { [weak self] _ in
            guard let self, let p = self.playing else { return }
            let next = self.stepIndex + 1
            if next < p.steps.count {
                self.stepIndex = next
                self.runStep()
            } else if p.loops {
                self.stepIndex = 0
                self.runStep()
            } else {
                self.stop()
            }
        }
    }
}
