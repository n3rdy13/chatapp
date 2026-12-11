import SwiftUI

@main
struct StoriesApp: App {
    @StateObject private var broadcaster: Broadcaster
    @StateObject private var library: Library
    @StateObject private var player: PatternPlayer
    @StateObject private var chat: ChatController
    @Environment(\.scenePhase) private var scenePhase

    init() {
        let broadcaster = Broadcaster()
        let library = Library()
        let player = PatternPlayer()
        _broadcaster = StateObject(wrappedValue: broadcaster)
        _library = StateObject(wrappedValue: library)
        _player = StateObject(wrappedValue: player)
        _chat = StateObject(wrappedValue: ChatController(broadcaster: broadcaster, library: library, player: player))
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(broadcaster)
                .environmentObject(library)
                .environmentObject(player)
                .environmentObject(chat)
                .onChange(of: broadcaster.lastFrequency) { _ in keepAwake() }
                .onChange(of: player.playing) { _ in keepAwake() }
        }
        .onChange(of: scenePhase) { phase in
            // iPhones can't send these broadcasts from the background, so a Stop sent once the
            // app is already in the background never reaches the device. Send it as the app
            // starts to leave the screen (inactive), while it can still broadcast. Face ID for
            // the adult lock also makes the app inactive for a moment, so that one is skipped.
            switch phase {
            case .inactive where !chat.isAuthenticating, .background:
                stopDevice()
            default:
                break
            }
        }
    }

    private func stopDevice() {
        let wasRunning = broadcaster.lastFrequency != 0 || player.playing != nil
        player.stop(sendStop: false)
        if wasRunning {
            broadcaster.send(frequency: 0, label: "Stop")
        }
        NotificationCenter.default.post(name: .deviceStoppedByApp, object: nil)
    }

    /// The phone mustn't lock while the device is running: a locked phone can't send the Stop.
    private func keepAwake() {
        UIApplication.shared.isIdleTimerDisabled = broadcaster.lastFrequency != 0 || player.playing != nil
    }
}

struct RootView: View {
    var body: some View {
        TabView {
            ChatTab()
                .tabItem { Label("Chat", systemImage: "bubble.left.and.bubble.right") }
            ControlView()
                .tabItem { Label("Remote", systemImage: "dial.medium") }
            PatternsView()
                .tabItem { Label("Patterns", systemImage: "waveform.path") }
            SettingsView()
                .tabItem { Label("Settings", systemImage: "gearshape") }
        }
        .tint(.pink)
    }
}
