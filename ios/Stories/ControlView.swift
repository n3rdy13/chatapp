import SwiftUI

struct ControlView: View {
    @EnvironmentObject var remote: Remote
    @EnvironmentObject var player: PatternPlayer
    @EnvironmentObject var library: Library
    @AppStorage("showExperimental") private var showUntested = false
    @AppStorage("holdToRun") private var holdToRun = false
    @AppStorage("dialLevel") private var selection = 1

    @State private var autoStopMinutes = 0
    @GestureState private var holding = false

    private var levels: [Int] { library.availableLevels(showUntested: showUntested) }
    private var runningByHand: Bool { remote.manualLevel != nil }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 18) {
                    StatusBar()

                    LevelDial(levels: levels,
                              selection: $selection,
                              isActive: runningByHand,
                              hint: holdToRun ? "HOLD BELOW TO RUN" : "TAP TO START",
                              onCommit: commit)
                        .frame(maxWidth: 300)
                        .padding(.top, 4)

                    HStack(spacing: 14) {
                        stepButton(by: -1, systemImage: "minus")
                        levelChips
                        stepButton(by: 1, systemImage: "plus")
                    }

                    if holdToRun { holdButton }

                    if let name = player.playingName {
                        Label("Playing \(name)", systemImage: "waveform.path")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.pink)
                    }

                    Card(title: "Mode") {
                        Toggle(isOn: $holdToRun) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Hold to run")
                                Text("The device runs only while your finger is on the button.")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }

                    if !library.customCommands.isEmpty {
                        Card(title: "My captured commands") {
                            LazyVGrid(columns: [GridItem(.adaptive(minimum: 100), spacing: 10)], spacing: 10) {
                                ForEach(library.customCommands) { command in
                                    Button(command.name) { remote.send(command) }
                                        .buttonStyle(.bordered)
                                        .frame(maxWidth: .infinity)
                                }
                            }
                        }
                    }

                    Card(title: "Auto-stop timer") {
                        Picker("Auto-stop", selection: $autoStopMinutes) {
                            Text("Off").tag(0)
                            ForEach([5, 10, 15, 30, 60], id: \.self) { Text("\($0)m").tag($0) }
                        }
                        .pickerStyle(.segmented)
                        if let end = remote.autoStopEnd {
                            TimelineView(.periodic(from: .now, by: 1)) { context in
                                Text("Stops in \(clockString(Int(end.timeIntervalSince(context.date))))")
                                    .font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                    }

                    Text("The device keeps its last command while another app is open, but Stories can only send commands while it's on screen. Come back here to stop it. In a chat with the remote switched on, the AI controls it too.")
                        .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                }
                .padding()
            }
            .navigationTitle("Remote")
        }
        .onChange(of: autoStopMinutes) { minutes in
            remote.setAutoStop(minutes: minutes)
        }
        .onChange(of: remote.autoStopEnd) { end in
            if end == nil && autoStopMinutes != 0 { autoStopMinutes = 0 }
        }
        .onChange(of: holding) { isHolding in
            if isHolding {
                remote.setLevel(selection)
            } else if runningByHand {
                remote.stop(label: "Released")
            }
        }
        .onChange(of: holdToRun) { _ in
            if runningByHand { remote.stop() }
        }
        .onAppear {
            if !levels.contains(selection) { selection = levels.first ?? 1 }
        }
    }

    /// A level picked on the dial or a chip.
    private func commit(_ level: Int) {
        selection = level
        if holdToRun {
            if holding { remote.setLevel(level) }
        } else {
            remote.setLevel(level)
        }
    }

    private func stepButton(by delta: Int, systemImage: String) -> some View {
        Button {
            let i = levels.firstIndex(of: selection) ?? 0
            let next = levels[min(max(i + delta, 0), levels.count - 1)]
            selection = next
            Haptics.tick()
            // − and + change a running level; when stopped they only pick one.
            if runningByHand { remote.setLevel(next) }
        } label: {
            Image(systemName: systemImage)
                .font(.title2.weight(.bold))
                .frame(width: 56, height: 56)
        }
        .buttonStyle(.bordered)
        .clipShape(Circle())
    }

    private var levelChips: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(levels, id: \.self) { level in
                        Button { commit(level) } label: {
                            Text("\(level)")
                                .font(.headline.monospacedDigit())
                                .frame(width: 38, height: 38)
                                .background(Circle().fill(chipColor(level)))
                        }
                        .buttonStyle(.plain)
                        .id(level)
                    }
                }
                .padding(.vertical, 4)
            }
            .onChange(of: selection) { level in
                withAnimation { proxy.scrollTo(level, anchor: .center) }
            }
        }
    }

    private func chipColor(_ level: Int) -> Color {
        if level == remote.manualLevel { return .pink }
        if level == selection { return Color.pink.opacity(0.35) }
        return Color.primary.opacity(0.08)
    }

    private var holdButton: some View {
        Text(holding ? "RUNNING · LET GO TO STOP" : "HOLD TO RUN LEVEL \(selection)")
            .font(.system(size: 18, weight: .heavy, design: .rounded))
            .frame(maxWidth: .infinity, minHeight: 76)
            .background(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .fill(holding ? Color.pink : Color.pink.opacity(0.22))
            )
            .scaleEffect(holding ? 0.97 : 1)
            .animation(.easeOut(duration: 0.15), value: holding)
            .gesture(
                DragGesture(minimumDistance: 0)
                    .updating($holding) { _, state, _ in state = true }
            )
            .accessibilityAddTraits(.isButton)
    }
}
