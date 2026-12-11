import SwiftUI

struct PatternsView: View {
    @EnvironmentObject var library: Library
    @EnvironmentObject var player: PatternPlayer
    @EnvironmentObject var broadcaster: Broadcaster

    var body: some View {
        NavigationStack {
            List {
                Section {
                    StopButton()
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                }
                Section("My patterns") {
                    ForEach($library.patterns) { $pattern in
                        HStack {
                            NavigationLink {
                                PatternEditor(pattern: $pattern)
                            } label: {
                                VStack(alignment: .leading) {
                                    Text(pattern.name).font(.headline)
                                    Text(summary(pattern)).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                            Button {
                                if player.playing?.id == pattern.id {
                                    player.stop()
                                    NotificationCenter.default.post(name: .deviceStoppedByApp, object: nil)
                                } else {
                                    player.play(pattern, using: broadcaster)
                                }
                            } label: {
                                Image(systemName: player.playing?.id == pattern.id ? "stop.circle.fill" : "play.circle.fill")
                                    .font(.title)
                            }
                            .buttonStyle(.borderless)
                        }
                    }
                    .onDelete { offsets in
                        if let playing = player.playing, offsets.contains(where: { library.patterns[$0].id == playing.id }) {
                            player.stop()
                            NotificationCenter.default.post(name: .deviceStoppedByApp, object: nil)
                        }
                        library.patterns.remove(atOffsets: offsets)
                    }
                    .onMove { library.patterns.move(fromOffsets: $0, toOffset: $1) }
                }
            }
            .navigationTitle("Patterns")
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) { EditButton() }
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button {
                        library.patterns.append(Pattern(name: "New pattern",
                                                        steps: [PatternStep(frequency: 1, seconds: 10)]))
                    } label: { Image(systemName: "plus") }
                }
            }
        }
    }

    private func summary(_ p: Pattern) -> String {
        let total = Int(p.steps.reduce(0) { $0 + $1.seconds })
        return "\(p.steps.count) steps · \(total)s\(p.loops ? " · loops" : "")"
    }
}

struct PatternEditor: View {
    @Binding var pattern: Pattern
    @AppStorage("showExperimental") private var showExperimental = false
    @EnvironmentObject var player: PatternPlayer
    @EnvironmentObject var broadcaster: Broadcaster

    private var maxFreq: Int { showExperimental ? DeviceProtocol.maxCalculated : DeviceProtocol.confirmedMax }

    var body: some View {
        Form {
            Section {
                TextField("Name", text: $pattern.name)
                Toggle("Loop", isOn: $pattern.loops)
                Button(player.playing?.id == pattern.id ? "Stop" : "Play") {
                    if player.playing?.id == pattern.id { player.stop() }
                    else { player.play(pattern, using: broadcaster) }
                }
            }
            Section("Steps") {
                ForEach($pattern.steps) { $step in
                    VStack(alignment: .leading, spacing: 6) {
                        Stepper(value: $step.frequency, in: 0...maxFreq) {
                            Text(step.frequency == 0 ? "Pause" : "Frequency \(step.frequency)")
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
            }
        }
        .navigationTitle(pattern.name)
        .toolbar { EditButton() }
    }
}
