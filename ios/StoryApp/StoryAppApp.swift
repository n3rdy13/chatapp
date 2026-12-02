import SwiftUI

@main
struct StoryAppApp: App {
    @StateObject private var app = AppState()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(app)
                .environmentObject(Speaker.shared)
                .task { await app.validateSession() }
                .onChange(of: scenePhase) { _, phase in
                    // Leaving the app always re-locks the adult profile.
                    if phase == .background { app.lockAdult() }
                }
        }
    }
}
