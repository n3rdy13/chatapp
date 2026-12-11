import SwiftUI

extension Notification.Name {
    /// The device was stopped from the app itself (not by the chat), so the chat forgets its queue.
    static let deviceStoppedByApp = Notification.Name("deviceStoppedByApp")
}

struct StopButton: View {
    @EnvironmentObject var broadcaster: Broadcaster
    @EnvironmentObject var player: PatternPlayer
    var onStop: () -> Void = {}

    var body: some View {
        Button {
            player.stop(sendStop: false)
            broadcaster.send(frequency: 0, label: "Stop")
            NotificationCenter.default.post(name: .deviceStoppedByApp, object: nil)
            onStop()
        } label: {
            Text("STOP")
                .font(.system(size: 28, weight: .heavy, design: .rounded))
                .frame(maxWidth: .infinity, minHeight: 64)
        }
        .buttonStyle(.borderedProminent)
        .tint(.red)
    }
}

struct StatusBar: View {
    @EnvironmentObject var broadcaster: Broadcaster

    var body: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(broadcaster.isReady ? Color.green : Color.orange)
                .frame(width: 10, height: 10)
            Text(broadcaster.statusText).font(.footnote)
            Spacer()
            Text("Last: \(broadcaster.lastSent)").font(.footnote).foregroundStyle(.secondary)
        }
    }
}

struct ControlView: View {
    @EnvironmentObject var broadcaster: Broadcaster
    @EnvironmentObject var player: PatternPlayer
    @EnvironmentObject var library: Library
    @AppStorage("showExperimental") private var showExperimental = false

    @State private var active: Int?
    @State private var autoStopMinutes = 0
    @State private var autoStopEnd: Date?
    private let ticker = Timer.publish(every: 1, on: .main, in: .common).autoconnect()
    @State private var now = Date()

    private let columns = Array(repeating: GridItem(.flexible(), spacing: 12), count: 3)

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 18) {
                    StatusBar()
                    StopButton { active = nil; autoStopEnd = nil }

                    if let p = player.playing {
                        Text("Playing pattern: \(p.name)")
                            .font(.subheadline).foregroundStyle(.pink)
                    }

                    section("Frequencies") {
                        LazyVGrid(columns: columns, spacing: 12) {
                            ForEach(1...DeviceProtocol.confirmedMax, id: \.self) { freqButton($0) }
                        }
                    }

                    if showExperimental {
                        section("Experimental (calculated, untested)") {
                            LazyVGrid(columns: columns, spacing: 12) {
                                ForEach((DeviceProtocol.confirmedMax + 1)...DeviceProtocol.maxCalculated, id: \.self) {
                                    freqButton($0)
                                }
                            }
                        }
                    }

                    if !library.customCommands.isEmpty {
                        section("My captured commands") {
                            LazyVGrid(columns: columns, spacing: 12) {
                                ForEach(library.customCommands) { cmd in
                                    Button(cmd.name) {
                                        if let bytes = DeviceProtocol.commandBytes(uuid5: cmd.uuid5, uuid6: cmd.uuid6) {
                                            player.stop(sendStop: false)
                                            broadcaster.send(payload: DeviceProtocol.payload(commandBytes: bytes),
                                                             label: cmd.name)
                                        }
                                    }
                                    .buttonStyle(.bordered)
                                    .frame(maxWidth: .infinity)
                                }
                            }
                        }
                    }

                    section("Auto-stop timer") {
                        Picker("Auto-stop", selection: $autoStopMinutes) {
                            Text("Off").tag(0)
                            ForEach([5, 10, 15, 30, 60], id: \.self) { Text("\($0) min").tag($0) }
                        }
                        .pickerStyle(.segmented)
                        .onChange(of: autoStopMinutes) { m in
                            autoStopEnd = m == 0 ? nil : Date().addingTimeInterval(Double(m) * 60)
                        }
                        if let end = autoStopEnd {
                            let left = max(0, Int(end.timeIntervalSince(now)))
                            Text("Stops in \(left / 60):\(String(format: "%02d", left % 60))")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                    }

                    Text("Keep this app open on screen while using it. iPhones can't send these signals from the background. In a chat with the remote switched on, the AI controls it too.")
                        .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                }
                .padding()
            }
            .navigationTitle("Remote")
        }
        .onReceive(ticker) { t in
            now = t
            if let end = autoStopEnd, t >= end {
                autoStopEnd = nil
                autoStopMinutes = 0
                active = nil
                player.stop(sendStop: false)
                broadcaster.send(frequency: 0, label: "Auto-stop")
                NotificationCenter.default.post(name: .deviceStoppedByApp, object: nil)
            }
        }
    }

    private func freqButton(_ f: Int) -> some View {
        Button {
            player.stop(sendStop: false)
            active = f
            broadcaster.send(frequency: f, label: "F\(f)")
        } label: {
            VStack(spacing: 4) {
                Text("\(f)").font(.system(size: 30, weight: .bold, design: .rounded))
                Text("Frequency").font(.caption2)
            }
            .frame(maxWidth: .infinity, minHeight: 78)
        }
        .buttonStyle(.bordered)
        .tint(active == f ? .pink : .gray)
    }

    private func section<C: View>(_ title: String, @ViewBuilder content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title).font(.headline)
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
