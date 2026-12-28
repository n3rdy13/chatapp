import SwiftUI

@main
struct StoriesApp: App {
    @StateObject private var broadcaster = Broadcaster.shared
    @StateObject private var library = Library.shared
    @StateObject private var player = PatternPlayer.shared
    @StateObject private var remote = Remote.shared
    @StateObject private var chat = ChatController(remote: Remote.shared, library: Library.shared)
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("stopOnLeave") private var stopOnLeave = false

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(broadcaster)
                .environmentObject(library)
                .environmentObject(player)
                .environmentObject(remote)
                .environmentObject(chat)
                .onChange(of: remote.runningSince) { _ in keepAwake() }
                .onAppear { keepAwake() }
        }
        .onChange(of: scenePhase) { phase in
            switch phase {
            case .active:
                remote.appBecameActive()
            case .inactive:
                // iPhones can't send these broadcasts from the background.
                // By default the device keeps running its last command while
                // another app is open (same as Pulse Remote). With "Stop when I
                // leave the app" on, Stop goes out now, while the app can still
                // send. Face ID for the adult lock also makes the app inactive
                // for a moment, so that one doesn't count as leaving.
                if stopOnLeave && remote.isRunning && !chat.isAuthenticating {
                    remote.stop(label: "Left app")
                }
            default:
                break
            }
        }
    }

    /// The phone mustn't lock while the device is running: a locked phone can't send the Stop.
    private func keepAwake() {
        UIApplication.shared.isIdleTimerDisabled = remote.isRunning
    }
}

struct RootView: View {
    var body: some View {
        TabView {
            ChatTab()
                .tabItem { Label("Chat", systemImage: "bubble.left.and.bubble.right") }
            ControlView()
                .withStopBar()
                .tabItem { Label("Remote", systemImage: "dial.medium") }
            PatternsView()
                .withStopBar()
                .tabItem { Label("Patterns", systemImage: "waveform.path") }
            SettingsView()
                .withStopBar()
                .tabItem { Label("Settings", systemImage: "gearshape") }
        }
        .tint(.pink)
        .preferredColorScheme(.dark) // the chat page is always dark
    }
}
