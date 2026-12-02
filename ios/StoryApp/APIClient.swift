import Foundation

struct APIError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

private struct ErrorBody: Decodable { let error: String }

private struct StreamEvent: Decodable {
    let delta: String?
    let done: Bool?
    let message: Message?
    let error: String?
}

// Lets us encode "some Encodable" without generics at the call site.
private struct AnyEncodable: Encodable {
    let value: any Encodable
    func encode(to encoder: Encoder) throws { try value.encode(to: encoder) }
}

@MainActor
final class APIClient {
    var baseURL: URL?
    var token: String?
    // True only while the adult profile is unlocked; sent as a header on every request.
    var adultUnlocked = false

    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    private func makeRequest(_ method: String, _ path: String, body: (any Encodable)? = nil) throws -> URLRequest {
        guard let baseURL else { throw APIError(message: "Set the server address first.") }
        var req = URLRequest(url: baseURL.appendingPathComponent(path))
        req.httpMethod = method
        req.timeoutInterval = 120
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if adultUnlocked { req.setValue("1", forHTTPHeaderField: "X-Adult-Unlocked") }
        if let body {
            req.httpBody = try encoder.encode(AnyEncodable(value: body))
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return req
    }

    private func check(_ data: Data, _ response: URLResponse) throws {
        guard let http = response as? HTTPURLResponse else {
            throw APIError(message: "No response from the server.")
        }
        guard (200..<300).contains(http.statusCode) else {
            let message = (try? decoder.decode(ErrorBody.self, from: data))?.error
            throw APIError(message: message ?? "Server error \(http.statusCode).")
        }
    }

    private func send<R: Decodable>(_ method: String, _ path: String, body: (any Encodable)? = nil) async throws -> R {
        let req = try makeRequest(method, path, body: body)
        let (data, resp) = try await URLSession.shared.data(for: req)
        try check(data, resp)
        return try decoder.decode(R.self, from: data)
    }

    private func sendVoid(_ method: String, _ path: String, body: (any Encodable)? = nil) async throws {
        let req = try makeRequest(method, path, body: body)
        let (data, resp) = try await URLSession.shared.data(for: req)
        try check(data, resp)
    }

    // ---- accounts ----

    func login(name: String, password: String) async throws -> LoginResponse {
        try await send("POST", "auth/login", body: LoginBody(name: name, password: password))
    }

    func me() async throws -> MeResponse {
        try await send("GET", "me")
    }

    // ---- characters ----

    func characters() async throws -> [StoryCharacter] {
        try await send("GET", "characters")
    }

    func character(id: String) async throws -> StoryCharacter {
        try await send("GET", "characters/\(id)")
    }

    func createCharacter(_ draft: CharacterDraft) async throws -> StoryCharacter {
        try await send("POST", "characters", body: draft)
    }

    func updateCharacter(id: String, _ draft: CharacterDraft) async throws -> StoryCharacter {
        try await send("PUT", "characters/\(id)", body: draft)
    }

    func deleteCharacter(id: String) async throws {
        try await sendVoid("DELETE", "characters/\(id)")
    }

    func importCard(_ file: Data) async throws -> ImportedCard {
        try await send("POST", "characters/import", body: ImportBody(fileBase64: file.base64EncodedString()))
    }

    // ---- chats ----

    func chats() async throws -> [Chat] {
        try await send("GET", "chats")
    }

    func createChat(characterID: String) async throws -> Chat {
        try await send("POST", "chats", body: NewChatBody(characterId: characterID))
    }

    func chatDetail(id: String) async throws -> ChatDetail {
        try await send("GET", "chats/\(id)")
    }

    func siblings(of messageID: String) async throws -> [Message] {
        try await send("GET", "messages/\(messageID)/siblings")
    }

    func setBranch(chatID: String, messageID: String) async throws {
        try await sendVoid("PUT", "chats/\(chatID)/branch", body: BranchBody(messageId: messageID))
    }

    // Streams the assistant's reply (server-sent events), calling onDelta with each piece.
    // Returns the saved reply message.
    func stream(_ path: String, body: any Encodable, onDelta: @MainActor (String) -> Void) async throws -> Message {
        let req = try makeRequest("POST", path, body: body)
        let (bytes, resp) = try await URLSession.shared.bytes(for: req)
        guard let http = resp as? HTTPURLResponse else {
            throw APIError(message: "No response from the server.")
        }
        if !(200..<300).contains(http.statusCode) {
            var data = Data()
            for try await byte in bytes { data.append(byte) }
            let message = (try? decoder.decode(ErrorBody.self, from: data))?.error
            throw APIError(message: message ?? "Server error \(http.statusCode).")
        }
        for try await line in bytes.lines {
            guard line.hasPrefix("data: ") else { continue }
            let event = try decoder.decode(StreamEvent.self, from: Data(line.dropFirst(6).utf8))
            if let err = event.error { throw APIError(message: err) }
            if let piece = event.delta { onDelta(piece) }
            if event.done == true, let saved = event.message { return saved }
        }
        throw APIError(message: "The reply ended early.")
    }
}
