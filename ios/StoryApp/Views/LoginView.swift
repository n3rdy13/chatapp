import SwiftUI

@MainActor
struct LoginView: View {
    @EnvironmentObject var app: AppState
    @State private var server = ""
    @State private var name = ""
    @State private var password = ""
    @State private var working = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("Server") {
                    TextField("https://your-server.example.com", text: $server)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                }
                Section("Account") {
                    TextField("Name", text: $name)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField("Password", text: $password)
                }
                if let error {
                    Section { Text(error).foregroundStyle(.red) }
                }
                Section {
                    Button {
                        Task { await signIn() }
                    } label: {
                        if working { ProgressView() } else { Text("Sign in") }
                    }
                    .disabled(working || server.isEmpty || name.isEmpty || password.isEmpty)
                }
            }
            .navigationTitle("Welcome")
            .onAppear { if server.isEmpty { server = app.serverURL } }
        }
    }

    private func signIn() async {
        working = true
        error = nil
        do {
            try await app.login(server: server, name: name, password: password)
        } catch {
            self.error = error.localizedDescription
        }
        working = false
    }
}
