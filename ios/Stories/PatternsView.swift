import SwiftUI

struct PatternsView: View {
    @EnvironmentObject var library: Library
    @EnvironmentObject var player: PatternPlayer
    @EnvironmentObject var remote: Remote
    @AppStorage("showExperimental") private var showUntested = false

    @AppStorage("surpriseLow") private var surpriseLow = 2
    @AppStorage("surpriseHigh") private var surpriseHigh = 6
    @AppStorage("surpriseMinSeconds") private var surpriseMinSeconds = 5
    @AppStorage("surpriseMaxSeconds") private var surpriseMaxSeconds = 20
    @AppStorage("surprisePauses") private var surprisePauses = true

    private var levels: [Int] { library.availableLevels(showUntested: showUntested) }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach($library.patterns) { $pattern in
                        PatternRow(pattern: $pattern)
                    }
                    .onDelete { offsets in
                        if let id = player.playingID,
                           offsets.contains(where: { library.patterns[$0].id == id }) {
                            remote.stop()
                        }
                        library.patterns.remove(atOffsets: offsets)
                    }
                    .onMove { library.patterns.move(fromOffsets: $0, toOffset: $1) }
                } header: {
                    Text("My patterns")
                } footer: {
                    Text("Edits apply right away, even while a pattern plays.")
                }

                surpriseSection
            }
            .navigationTitle("Patterns")
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) { EditButton() }
                ToolbarItem(placement: .navigationBarTrailing) { addMenu }
            }
        }
    }

    private var addMenu: some View {
        Menu {
            Button("Blank pattern") {
                library.patterns.append(Pattern(name: "New pattern",
                                                steps: [PatternStep(frequency: 1, seconds: 10)]))
            }
            Button("Ramp up") {
                library.patterns.append(Pattern(name: "Ramp up",
                                                steps: levels.map { PatternStep(frequency: $0, seconds: 15) },
                                                loops: false))
            }
            Button("Ramp up and down") {
                let up = levels.map { PatternStep(frequency: $0, seconds: 10) }
                let down = levels.dropFirst().dropLast().reversed().map { PatternStep(frequency: $0, seconds: 10) }
                library.patterns.append(Pattern(name: "Ramp up and down", steps: up + down))
            }
        } label: {
            Image(systemName: "plus")
        }
    }

    private var surpriseSection: some View {
        Section {
            let low = levels.contains(surpriseLow) ? surpriseLow : (levels.first ?? 1)
            let high = levels.contains(surpriseHigh) ? surpriseHigh : (levels.last ?? 7)
            Picker("Lowest level", selection: $surpriseLow) {
                ForEach(levels, id: \.self) { Text("\($0)").tag($0) }
            }
            Picker("Highest level", selection: $surpriseHigh) {
                ForEach(levels, id: \.self) { Text("\($0)").tag($0) }
            }
            Stepper("Shortest: \(surpriseMinSeconds) s", value: $surpriseMinSeconds, in: 2...300)
            Stepper("Longest: \(surpriseMaxSeconds) s", value: $surpriseMaxSeconds, in: 2...600)
            Toggle("Include pauses", isOn: $surprisePauses)
            Button {
                if player.random != nil {
                    remote.stop()
                } else {
                    let range = min(low, high)...max(low, high)
                    remote.playRandom(RandomSettings(levels: levels.filter { range.contains($0) },
                                                     minSeconds: Double(surpriseMinSeconds),
                                                     maxSeconds: Double(surpriseMaxSeconds),
                                                     pauses: surprisePauses))
                }
            } label: {
                Label(player.random != nil ? "Stop Surprise" : "Play Surprise",
                      systemImage: player.random != nil ? "stop.circle.fill" : "shuffle")
                    .font(.headline)
            }
        } header: {
            Text("Surprise me")
        } footer: {
            Text("Picks a random level for a random time, over and over, until you stop it.")
        }
    }
}

struct PatternRow: View {
    @Binding var pattern: Pattern
    @EnvironmentObject var player: PatternPlayer
    @EnvironmentObject var remote: Remote

    private var isPlaying: Bool { player.playingID == pattern.id }

    var body: some View {
        HStack(spacing: 12) {
            NavigationLink {
                PatternEditor(pattern: $pattern)
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    Text(pattern.name).font(.headline)
                    PatternGraph(steps: pattern.steps, highlight: isPlaying ? player.stepIndex : nil)
                        .frame(height: 26)
                    Text(summary).font(.caption).foregroundStyle(.secondary)
                }
                .padding(.vertical, 4)
            }
            Button {
                remote.toggle(pattern)
            } label: {
                Image(systemName: isPlaying ? "stop.circle.fill" : "play.circle.fill")
                    .font(.system(size: 34))
                    .foregroundStyle(isPlaying ? Color.red : Color.pink)
            }
            .buttonStyle(.borderless)
        }
    }

    private var summary: String {
        "\(pattern.steps.count) steps · \(clockString(Int(pattern.totalSeconds)))\(pattern.loops ? " · loops" : "")"
    }
}

struct PatternEditor: View {
    @Binding var pattern: Pattern
    @AppStorage("showExperimental") private var showUntested = false
    @EnvironmentObject var player: PatternPlayer
    @EnvironmentObject var remote: Remote
    @EnvironmentObject var library: Library

    @State private var showingRamp = false

    private var isPlaying: Bool { player.playingID == pattern.id }

    var body: some View {
        Form {
            Section {
                TextField("Name", text: $pattern.name)
                Toggle("Loop", isOn: $pattern.loops)
                PatternGraph(steps: pattern.steps, highlight: isPlaying ? player.stepIndex : nil)
                    .frame(height: 60)
                    .padding(.vertical, 6)
                Button(isPlaying ? "Stop" : "Play") { remote.toggle(pattern) }
            }
            Section("Steps") {
                ForEach($pattern.steps) { $step in
                    VStack(alignment: .leading, spacing: 6) {
                        Picker(selection: $step.frequency) {
                            ForEach(levelChoices(including: step.frequency), id: \.self) { level in
                                Text(level == 0 ? "Pause" : "Level \(level)").tag(level)
                            }
                        } label: {
                            Text(step.frequency == 0 ? "Pause" : "Level \(step.frequency)")
                        }
                        Stepper(value: $step.seconds, in: 2...600, step: step.seconds < 30 ? 1 : 5) {
                            Text("\(Int(step.seconds)) seconds").foregroundStyle(.secondary)
                        }
                    }
                }
                .onDelete { pattern.steps.remove(atOffsets: $0) }
                .onMove { pattern.steps.move(fromOffsets: $0, toOffset: $1) }
                Button {
                    let last = pattern.steps.last ?? PatternStep(frequency: 1, seconds: 10)
                    pattern.steps.append(PatternStep(frequency: last.frequency, seconds: last.seconds))
                } label: { Label("Add step", systemImage: "plus") }
                Button {
                    showingRamp = true
                } label: { Label("Add ramp", systemImage: "chart.line.uptrend.xyaxis") }
            }
        }
        .navigationTitle(pattern.name)
        .toolbar { EditButton() }
        .sheet(isPresented: $showingRamp) {
            RampSheet(levels: library.availableLevels(showUntested: showUntested)) { steps in
                pattern.steps.append(contentsOf: steps)
            }
        }
    }

    private func levelChoices(including current: Int) -> [Int] {
        let levels = library.availableLevels(showUntested: showUntested)
        return Array(Set([0, current] + levels)).sorted()
    }
}

/// Adds steps that climb or fall one level at a time.
struct RampSheet: View {
    let levels: [Int]
    var onAdd: ([PatternStep]) -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var from = 1
    @State private var to = 7
    @State private var seconds = 10

    var body: some View {
        NavigationStack {
            Form {
                Picker("From level", selection: $from) {
                    ForEach(levels, id: \.self) { Text("\($0)").tag($0) }
                }
                Picker("To level", selection: $to) {
                    ForEach(levels, id: \.self) { Text("\($0)").tag($0) }
                }
                Stepper("\(seconds) seconds each", value: $seconds, in: 2...120)
                Section {
                    PatternGraph(steps: rampSteps).frame(height: 50)
                }
            }
            .navigationTitle("Add ramp")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Add") {
                        onAdd(rampSteps)
                        dismiss()
                    }
                }
            }
            .onAppear {
                from = levels.first ?? 1
                to = levels.last ?? 7
            }
        }
        .presentationDetents([.medium])
    }

    /// Only levels that are on offer, in order from one end to the other.
    private var rampSteps: [PatternStep] {
        let picked = levels.filter { $0 >= min(from, to) && $0 <= max(from, to) }
        let ordered = from <= to ? picked : picked.reversed()
        return ordered.map { PatternStep(frequency: $0, seconds: Double(seconds)) }
    }
}
