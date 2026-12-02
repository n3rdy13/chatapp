import AVFoundation
import SwiftUI

struct SettingsView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var speaker: Speaker
    @AppStorage("autoRead") private var autoRead = false
    @AppStorage("speechRate") private var speechRate = Double(AVSpeechUtteranceDefaultSpeechRate)
    @AppStorage("narratorVoice") private var narratorVoice = ""

    var body: some View {
        NavigationStack {
            Form {
                Section("Signed in") {
                    Text(app.userName ?? "")
                    Text(app.serverURL).foregroundStyle(.secondary).font(.footnote)
                }

                Section {
                    Button(app.adultUnlocked ? "Lock now" : "Unlock with Face ID") {
                        Task {
                            if app.adultUnlocked { app.lockAdult() } else { await app.unlockAdult() }
                        }
                    }
                } header: {
                    Text("Adult profile")
                } footer: {
                    Text("Adult characters and chats stay hidden until you unlock. It locks again whenever you leave the app.")
                }

                Section {
                    Toggle("Read new replies aloud", isOn: $autoRead)
                    VStack(alignment: .leading) {
                        Text("Speed")
                        Slider(
                            value: $speechRate,
                            in: Double(AVSpeechUtteranceMinimumSpeechRate)...Double(AVSpeechUtteranceMaximumSpeechRate)
                        )
                    }
                    Picker("Narrator voice", selection: $narratorVoice) {
                        Text("Best available").tag("")
                        ForEach(Speaker.voices) { voice in
                            Text(voice.label).tag(voice.id)
                        }
                    }
                    Button("Test voice") {
                        speaker.speak("The door creaks open, and the story begins.", id: "test")
                    }
                } header: {
                    Text("Reading aloud")
                } footer: {
                    Text("You can also select any words in a message and tap Speak. Enhanced voices sound better: download them in iOS Settings, Accessibility, Spoken Content, Voices.")
                }

                Section {
                    Button("Sign out", role: .destructive) { app.logout() }
                }
            }
            .navigationTitle("Settings")
        }
    }
}
