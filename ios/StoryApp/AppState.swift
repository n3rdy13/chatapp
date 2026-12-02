import Foundation
import LocalAuthentication
import SwiftUI

@MainActor
final class AppState: ObservableObject {
    let api = APIClient()

    @Published var userName: String?
    @Published var serverURL: String
    // Adult content is visible only while this is true. It resets whenever the app leaves the screen.
    @Published private(set) var adultUnlocked = false

    var isLoggedIn: Bool { userName != nil }

    init() {
        let savedURL = UserDefaults.standard.string(forKey: "serverURL") ?? ""
        serverURL = savedURL
        if let token = Keychain.get("token"),
           let name = UserDefaults.standard.string(forKey: "userName"),
           let url = URL(string: savedURL) {
            api.token = token
            api.baseURL = url
            userName = name
        }
    }

    func login(server: String, name: String, password: String) async throws {
        var address = server.trimmingCharacters(in: .whitespacesAndNewlines)
        if !address.contains("://") { address = "https://" + address }
        guard let url = URL(string: address), url.host != nil else {
            throw APIError(message: "That server address doesn't look right.")
        }
        api.baseURL = url
        api.token = nil
        let result = try await api.login(name: name.trimmingCharacters(in: .whitespaces), password: password)
        api.token = result.token
        Keychain.set(result.token, for: "token")
        UserDefaults.standard.set(address, forKey: "serverURL")
        UserDefaults.standard.set(name, forKey: "userName")
        serverURL = address
        userName = name
    }

    // Called at launch: if the server no longer accepts our token, sign out.
    func validateSession() async {
        guard isLoggedIn else { return }
        do {
            _ = try await api.me()
        } catch let error as APIError where error.message == "unauthorized" {
            logout()
        } catch {
            // Offline or server down: stay signed in.
        }
    }

    func logout() {
        lockAdult()
        Keychain.remove("token")
        UserDefaults.standard.removeObject(forKey: "userName")
        api.token = nil
        userName = nil
    }

    // Face ID, with the device passcode as the fallback.
    @discardableResult
    func unlockAdult() async -> Bool {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else { return false }
        do {
            let ok = try await context.evaluatePolicy(
                .deviceOwnerAuthentication,
                localizedReason: "Unlock your adult profile"
            )
            if ok { setAdult(true) }
            return ok
        } catch {
            return false
        }
    }

    func lockAdult() {
        setAdult(false)
    }

    private func setAdult(_ value: Bool) {
        adultUnlocked = value
        api.adultUnlocked = value
    }
}
