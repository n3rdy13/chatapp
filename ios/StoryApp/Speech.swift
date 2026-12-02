import AVFoundation
import Foundation

// Reads text aloud with the iPhone's own voices (free, works offline).
// Enhanced and Premium voices sound much better: download them in
// Settings > Accessibility > Spoken Content > Voices.
@MainActor
final class Speaker: NSObject, ObservableObject, AVSpeechSynthesizerDelegate {
    static let shared = Speaker()

    @Published private(set) var speakingID: String?
    private let synthesizer = AVSpeechSynthesizer()

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    struct VoiceOption: Identifiable, Hashable {
        let id: String      // AVSpeechSynthesisVoice identifier
        let label: String
    }

    // English voices, best quality first.
    static var voices: [VoiceOption] {
        AVSpeechSynthesisVoice.speechVoices()
            .filter { $0.language.hasPrefix("en") }
            .sorted { a, b in
                a.quality.rawValue != b.quality.rawValue
                    ? a.quality.rawValue > b.quality.rawValue
                    : a.name < b.name
            }
            .map { VoiceOption(id: $0.identifier, label: "\($0.name) (\(qualityName($0.quality)))") }
    }

    private static func qualityName(_ quality: AVSpeechSynthesisVoiceQuality) -> String {
        switch quality {
        case .premium: return "premium"
        case .enhanced: return "enhanced"
        default: return "standard"
        }
    }

    // Picks the character's voice, else the narrator voice from Settings, else the best English voice.
    private func resolveVoice(_ preferred: String?) -> AVSpeechSynthesisVoice? {
        if let preferred, let voice = AVSpeechSynthesisVoice(identifier: preferred) { return voice }
        let narrator = UserDefaults.standard.string(forKey: "narratorVoice") ?? ""
        if !narrator.isEmpty, let voice = AVSpeechSynthesisVoice(identifier: narrator) { return voice }
        if let best = Self.voices.first, let voice = AVSpeechSynthesisVoice(identifier: best.id) { return voice }
        return AVSpeechSynthesisVoice(language: "en-US")
    }

    // Roleplay text is full of *action markers*; don't read the asterisks out.
    private func spoken(_ text: String) -> String {
        text.replacingOccurrences(of: "*", with: "")
            .replacingOccurrences(of: "_", with: " ")
    }

    func speak(_ text: String, id: String, voiceID: String? = nil) {
        stop()
        // .playback keeps speaking when the screen locks or the silent switch is on.
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
        try? session.setActive(true)

        let utterance = AVSpeechUtterance(string: spoken(text))
        utterance.voice = resolveVoice(voiceID)
        let savedRate = UserDefaults.standard.double(forKey: "speechRate")
        utterance.rate = savedRate > 0 ? Float(savedRate) : AVSpeechUtteranceDefaultSpeechRate
        speakingID = id
        synthesizer.speak(utterance)
    }

    func stop() {
        synthesizer.stopSpeaking(at: .immediate)
        speakingID = nil
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in self.speakingID = nil }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor in self.speakingID = nil }
    }
}
