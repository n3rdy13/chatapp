import SwiftUI

struct RootView: View {
    @EnvironmentObject var app: AppState
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        ZStack {
            if app.isLoggedIn {
                MainTabs()
            } else {
                LoginView()
            }
            // Blank cover whenever the app isn't active, so nothing shows in the app switcher.
            if scenePhase != .active {
                Color(.systemBackground).ignoresSafeArea()
            }
        }
    }
}

struct MainTabs: View {
    var body: some View {
        TabView {
            ChatsView()
                .tabItem { Label("Chats", systemImage: "bubble.left.and.bubble.right") }
            CharactersView()
                .tabItem { Label("Characters", systemImage: "person.2") }
            SettingsView()
                .tabItem { Label("Settings", systemImage: "gearshape") }
        }
    }
}

// Lock icon shown in the toolbar of the lists. Tap to unlock (Face ID) or lock again.
struct AdultLockButton: View {
    @EnvironmentObject var app: AppState

    var body: some View {
        Button {
            Task {
                if app.adultUnlocked {
                    app.lockAdult()
                } else {
                    await app.unlockAdult()
                }
            }
        } label: {
            Image(systemName: app.adultUnlocked ? "lock.open.fill" : "lock.fill")
        }
        .accessibilityLabel(app.adultUnlocked ? "Lock adult profile" : "Unlock adult profile")
    }
}

struct AdultBadge: View {
    var body: some View {
        Text("18+")
            .font(.caption2.bold())
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Color.red.opacity(0.18), in: Capsule())
            .foregroundStyle(.red)
    }
}
