import Foundation

// These mirror the server's JSON. Unknown fields in a response are ignored.

struct LoginResponse: Decodable {
    let token: String
    let userId: String
}

struct MeResponse: Decodable {
    let id: String
    let name: String
    let adult_model_configured: Bool?
}

struct StoryCharacter: Codable, Identifiable, Hashable {
    let id: String
    var name: String
    var description: String
    var personality: String
    var scenario: String
    var first_message: String
    var example_dialogue: String
    var voice_id: String?
    var adult: Bool
}

// What the editor works on; also the body sent when saving.
struct CharacterDraft: Codable, Equatable {
    var name = ""
    var description = ""
    var personality = ""
    var scenario = ""
    var first_message = ""
    var example_dialogue = ""
    var voice_id: String? = nil
    var adult = false

    init() {}

    init(_ c: StoryCharacter) {
        name = c.name
        description = c.description
        personality = c.personality
        scenario = c.scenario
        first_message = c.first_message
        example_dialogue = c.example_dialogue
        voice_id = c.voice_id
        adult = c.adult
    }
}

struct ImportedCard: Decodable {
    let name: String
    let description: String
    let personality: String
    let scenario: String
    let first_message: String
    let example_dialogue: String
}

struct Chat: Codable, Identifiable, Hashable {
    let id: String
    var title: String
    let character_id: String
    var character_name: String?
    var adult: Bool
    var active_leaf: String?
}

struct Message: Codable, Identifiable, Hashable {
    let id: String
    let parent_id: String?
    let role: String
    var content: String
    var branch_index: Int? = nil
    var branch_count: Int? = nil
}

struct ChatDetail: Decodable {
    let chat: Chat
    let messages: [Message]
}

// ---- request bodies ----

struct LoginBody: Encodable {
    let name: String
    let password: String
}

struct NewChatBody: Encodable {
    let characterId: String
}

struct SendBody: Encodable {
    let content: String
    let stream: Bool
}

// Used when editing an earlier message: parentId must be sent even when it is null.
struct SendBranchBody: Encodable {
    let content: String
    let parentId: String?
    let stream: Bool

    enum Keys: String, CodingKey { case content, parentId, stream }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(content, forKey: .content)
        try c.encode(parentId, forKey: .parentId)
        try c.encode(stream, forKey: .stream)
    }
}

struct RegenBody: Encodable {
    let messageId: String
    let stream: Bool
}

struct BranchBody: Encodable {
    let messageId: String
}

struct ImportBody: Encodable {
    let fileBase64: String
}
