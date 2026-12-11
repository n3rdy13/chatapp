import SwiftUI

struct SettingsView: View {
    @EnvironmentObject var broadcaster: Broadcaster
    @EnvironmentObject var library: Library
    @EnvironmentObject var chat: ChatController
    @State private var serverDraft = ""
    @AppStorage("showExperimental") private var showUntested = false
    @AppStorage("burstSeconds") private var burstSeconds = 1.2
    @AppStorage("stopOnLeave") private var stopOnLeave = false
    @AppStorage("haptics") private var haptics = true

    @State private var newName = ""
    @State private var newU5 = ""
    @State private var newU6 = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://stories.example.com", text: $serverDraft)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                    Button("Save and reload") { chat.setServer(serverDraft) }
                        .disabled(ChatController.normalized(serverDraft) == nil
                                  || ChatController.normalized(serverDraft) == chat.serverURL)
                    Button("Reload chat") { chat.load() }
                } header: {
                    Text("Chat server")
                } footer: {
                    Text("The address of your Stories server. Only this site can control the device.")
                }

                Section {
                    NavigationLink {
                        DevicesView()
                    } label: {
                        LabeledContent("Devices", value: library.activeDevice?.name ?? "None")
                    }
                    NavigationLink("Test frequencies 8–15") { TestLevelsView() }
                    Toggle("Show untested frequencies", isOn: $showUntested)
                } footer: {
                    Text("Frequencies 8–15 are calculated, not captured. Test them to add the ones that work to your dial. The AI in a chat never goes above 7.")
                }

                Section {
                    Toggle("Stop when I leave the app", isOn: $stopOnLeave)
                } header: {
                    Text("Leaving the app")
                } footer: {
                    Text("Off: the device keeps its last command when you switch apps or lock the phone. A playing pattern holds its current step until you come back. On: Stop goes out as you leave, including when you pull down Notification Center.")
                }

                Section {
                    Toggle("Haptics", isOn: $haptics)
                    VStack(alignment: .leading) {
                        Text("Send each command for \(burstSeconds, specifier: "%.1f") s")
                        Slider(value: $burstSeconds, in: 0.5...3, step: 0.1)
                    }
                } footer: {
                    Text("Raise the send time if the device sometimes misses a press.")
                }

                Section {
                    TextField("Name (e.g. Mode X)", text: $newName)
                    TextField("5th service ID (e.g. E76E)", text: $newU5)
                        .textInputAutocapitalization(.characters).autocorrectionDisabled()
                    TextField("6th service ID (e.g. 0BE1)", text: $newU6)
                        .textInputAutocapitalization(.characters).autocorrectionDisabled()
                    Button("Add command") {
                        library.customCommands.append(
                            CustomCommand(name: newName.isEmpty ? "Custom" : newName, uuid5: newU5, uuid6: newU6))
                        newName = ""; newU5 = ""; newU6 = ""
                    }
                    .disabled(DeviceProtocol.commandBytes(uuid5: newU5, uuid6: newU6) == nil)
                } header: {
                    Text("Add a captured command")
                } footer: {
                    Text("Type the 5th and 6th numbers from nRF Connect's service UUID list. It shows up as a button on the Control tab.")
                }

                if !library.customCommands.isEmpty {
                    Section("Captured commands") {
                        ForEach(library.customCommands) { c in
                            HStack {
                                Text(c.name)
                                Spacer()
                                Text("\(c.uuid5), \(c.uuid6)").font(.caption.monospaced()).foregroundStyle(.secondary)
                            }
                        }
                        .onDelete { library.customCommands.remove(atOffsets: $0) }
                    }
                }

                Section {
                    Text("“Start Climb in Stories”")
                    Text("“Stop Stories”")
                } header: {
                    Text("Siri")
                } footer: {
                    Text("Siri opens the app to send the command. Set level and more are in the Shortcuts app.")
                }

                Section("Status") {
                    LabeledContent("Bluetooth", value: broadcaster.statusText)
                    LabeledContent("Last sent", value: broadcaster.lastSent)
                    LabeledContent("Device ID", value: DeviceProtocol.hexString(DeviceProtocol.header))
                        .font(.footnote.monospaced())
                }
            }
            .navigationTitle("Settings")
            .onAppear { serverDraft = chat.serverURL.absoluteString }
        }
    }
}

struct DevicesView: View {
    @EnvironmentObject var library: Library
    @EnvironmentObject var remote: Remote

    @State private var newName = ""
    @State private var newHex = ""

    var body: some View {
        Form {
            Section {
                ForEach(library.devices) { device in
                    Button {
                        if library.activeDevice?.id != device.id {
                            if remote.isRunning { remote.stop() }
                            library.activeDeviceID = device.id
                        }
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(device.name).foregroundStyle(.primary)
                                Text(device.idHex).font(.caption.monospaced()).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if library.activeDevice?.id == device.id {
                                Image(systemName: "checkmark").foregroundStyle(.pink)
                            }
                        }
                    }
                }
                .onDelete { offsets in
                    guard library.devices.count > offsets.count else { return }
                    library.devices.remove(atOffsets: offsets)
                }
            } header: {
                Text("My devices")
            } footer: {
                Text("Tap one to control it. The current device is stopped before switching.")
            }

            Section {
                TextField("Name", text: $newName)
                TextField("Device ID (16 hex digits)", text: $newHex)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .font(.body.monospaced())
                Button("Add device") {
                    guard let bytes = DeviceProtocol.bytes(fromHex: newHex) else { return }
                    library.devices.append(SavedDevice(name: newName.isEmpty ? "Device \(library.devices.count + 1)" : newName,
                                                       idHex: DeviceProtocol.hexString(bytes)))
                    newName = ""
                    newHex = ""
                }
                .disabled(DeviceProtocol.bytes(fromHex: newHex) == nil)
            } header: {
                Text("Add a device")
            } footer: {
                Text("In nRF Connect, take the first four service UUIDs of the device's broadcast. For each one, write its last two digits, then its first two. Your first device's 08F9, C949, A8C1, D1C1 give F9 08 49 C9 C1 A8 C1 D1.")
            }
        }
        .navigationTitle("Devices")
    }
}

struct TestLevelsView: View {
    @EnvironmentObject var library: Library
    @EnvironmentObject var remote: Remote

    var body: some View {
        Form {
            Section {
                ForEach((DeviceProtocol.confirmedMax + 1)...DeviceProtocol.maxCalculated, id: \.self) { level in
                    HStack(spacing: 14) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Level \(level)").font(.headline)
                            Text(statusText(level)).font(.caption).foregroundStyle(statusColor(level))
                        }
                        Spacer()
                        Button("Send") { remote.setLevel(level) }
                            .buttonStyle(.bordered)
                        Button { library.levelTests[level] = true } label: {
                            Image(systemName: "checkmark.circle.fill").font(.title2)
                        }
                        .buttonStyle(.borderless)
                        .tint(.green)
                        Button { library.levelTests[level] = false } label: {
                            Image(systemName: "xmark.circle.fill").font(.title2)
                        }
                        .buttonStyle(.borderless)
                        .tint(.red)
                    }
                }
            } header: {
                Text("Send, watch, then mark")
            } footer: {
                Text("Send one level at a time and stop between tests. Check marks add a level to your dial and patterns. Levels 8 and 9 are calculated from your captures. 10 to 15 use the same math but are less certain.")
            }

            Section {
                Button("Clear all results", role: .destructive) { library.levelTests = [:] }
            }
        }
        .navigationTitle("Test frequencies")
    }

    private func statusText(_ level: Int) -> String {
        switch library.levelTests[level] {
        case true?: return "Works · on your dial"
        case false?: return "Doesn't work · hidden"
        case nil: return "Not tested"
        }
    }

    private func statusColor(_ level: Int) -> Color {
        switch library.levelTests[level] {
        case true?: return .green
        case false?: return .red
        case nil: return .secondary
        }
    }
}
