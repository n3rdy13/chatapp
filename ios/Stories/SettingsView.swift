import SwiftUI

struct SettingsView: View {
    @EnvironmentObject var broadcaster: Broadcaster
    @EnvironmentObject var library: Library
    @EnvironmentObject var chat: ChatController
    @AppStorage("showExperimental") private var showExperimental = false
    @State private var serverDraft = ""
    @AppStorage("burstSeconds") private var burstSeconds = 1.2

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
                    Toggle("Show frequencies 8–15", isOn: $showExperimental)
                } footer: {
                    Text("These are calculated, not captured. Test them and tell Claude which ones work. The AI in a chat never goes above 7.")
                }

                Section {
                    VStack(alignment: .leading) {
                        Text("Send each command for \(burstSeconds, specifier: "%.1f") s")
                        Slider(value: $burstSeconds, in: 0.5...3, step: 0.1)
                    }
                } footer: {
                    Text("Raise this if the device sometimes misses a button press.")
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

                Section("Status") {
                    LabeledContent("Bluetooth", value: broadcaster.statusText)
                    LabeledContent("Last sent", value: broadcaster.lastSent)
                    LabeledContent("Device ID", value: DeviceProtocol.uuidStrings(
                        payload: DeviceProtocol.payload(for: 0)).prefix(4).joined(separator: " "))
                }
            }
            .navigationTitle("Settings")
            .onAppear { serverDraft = chat.serverURL.absoluteString }
        }
    }
}
