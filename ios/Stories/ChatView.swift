import Combine
import LocalAuthentication
import SwiftUI
import UIKit
import WebKit

/// The chat: your Stories site in a web view, with a bridge so the page can run the device
/// (the AI's tags) and use Face ID for the adult lock.
///
/// Page → app:
///   window.webkit.messageHandlers.storyDevice.postMessage({ type: "level", level: 4 })
///                                                         { type: "stop" }
///                                                         { type: "pattern", name: "Waves" }
///   await window.webkit.messageHandlers.storyAuth.postMessage({ reason: "…" })  → true/false
/// App → page:
///   window.storyNative = { device: true, faceID: true, patterns: [...], version: 1 }  (before the page loads)
///   window "story-native" event { type: "stopped" } when the app stopped the device itself,
///                              { type: "manual" } when you started something by hand on the
///                              Remote or Patterns tab (the chat drops what it had queued).
///
/// Only pages from the chat server's own address can use the bridge.
final class ChatController: NSObject, ObservableObject {
    static let defaultServer = URL(string: "https://stories.drumcoach.guru")!

    let webView: WKWebView
    @Published private(set) var serverURL: URL
    @Published var loadError: String?
    /// True while the Face ID prompt for the adult lock is up (it makes the app inactive).
    private(set) var isAuthenticating = false

    private let remote: Remote
    private let library: Library
    private var bag = Set<AnyCancellable>()
    /// Where each download is being saved.
    fileprivate var downloads: [ObjectIdentifier: URL] = [:]

    init(remote: Remote, library: Library) {
        self.remote = remote
        self.library = library
        serverURL = UserDefaults.standard.string(forKey: "serverURL").flatMap(ChatController.normalized) ?? ChatController.defaultServer

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default() // keeps you signed in
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = [] // read-aloud audio can start by itself
        config.applicationNameForUserAgent = "StoriesApp/1"
        webView = WKWebView(frame: .zero, configuration: config)
        super.init()

        let ucc = config.userContentController
        ucc.add(WeakHandler(self), name: "storyDevice")
        ucc.addScriptMessageHandler(WeakReplyHandler(self), contentWorld: .page, name: "storyAuth")
        installInfoScript()

        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.isOpaque = false
        webView.backgroundColor = .systemBackground
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        if #available(iOS 16.4, *) { webView.isInspectable = true }

        // The page learns about new or renamed patterns straight away.
        library.$patterns
            .dropFirst()
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.installInfoScript(updateNow: true) }
            .store(in: &bag)
        NotificationCenter.default.publisher(for: .deviceStoppedByApp)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.tellPage("stopped") }
            .store(in: &bag)
        NotificationCenter.default.publisher(for: .deviceTakenOverByApp)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.tellPage("manual") }
            .store(in: &bag)

        load()
    }

    // MARK: Loading

    func load() {
        loadError = nil
        webView.load(URLRequest(url: serverURL))
    }

    func setServer(_ text: String) {
        guard let url = ChatController.normalized(text) else { return }
        UserDefaults.standard.set(url.absoluteString, forKey: "serverURL")
        serverURL = url
        load()
    }

    /// "stories.example.com" → https://stories.example.com (https only; nothing after the host).
    static func normalized(_ text: String) -> URL? {
        var t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty { return nil }
        if !t.lowercased().hasPrefix("http") { t = "https://" + t }
        guard let c = URLComponents(string: t), c.scheme?.lowercased() == "https", let host = c.host, !host.isEmpty else { return nil }
        var out = URLComponents()
        out.scheme = "https"
        out.host = host.lowercased()
        out.port = c.port
        return out.url
    }

    fileprivate func isServer(_ url: URL?) -> Bool {
        guard let url, url.scheme == "https" else { return false }
        return url.host?.lowercased() == serverURL.host?.lowercased() && url.port == serverURL.port
    }

    fileprivate func isTrusted(_ frame: WKFrameInfo) -> Bool {
        let o = frame.securityOrigin
        return frame.isMainFrame && o.protocol == "https" && o.host.lowercased() == serverURL.host?.lowercased()
            && (o.port == 0 ? nil : o.port) == serverURL.port
    }

    // MARK: Bridge

    private func infoJSON() -> String {
        let info: [String: Any] = [
            "device": true,
            "faceID": LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil),
            "patterns": library.patterns.map(\.name),
            "version": 2,
        ]
        let data = (try? JSONSerialization.data(withJSONObject: info)) ?? Data("{}".utf8)
        return String(data: data, encoding: .utf8) ?? "{}"
    }

    private func installInfoScript(updateNow: Bool = false) {
        let source = "window.storyNative = \(infoJSON());"
        let ucc = webView.configuration.userContentController
        ucc.removeAllUserScripts()
        ucc.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        if updateNow { webView.evaluateJavaScript(source) }
    }

    private func tellPage(_ type: String) {
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('story-native',{detail:{type:'\(type)'}}))")
    }

    fileprivate func handleDevice(_ body: Any) {
        // Nothing sent from the background reaches the device, so ignore it rather than show
        // the device as stopped while it keeps running. (The page used to send Stop when the
        // app went to the background.)
        guard UIApplication.shared.applicationState != .background else { return }
        guard let body = body as? [String: Any], let type = body["type"] as? String else { return }
        switch type {
        case "level":
            let asked = (body["level"] as? NSNumber)?.intValue ?? 0
            // The AI only ever gets the tested frequencies.
            let level = min(max(asked, 0), DeviceProtocol.confirmedMax)
            if level == 0 { remote.stop(fromChat: true) } else { remote.setLevel(level, fromChat: true) }
        case "stop":
            remote.stop(fromChat: true)
        case "pattern":
            guard let name = body["name"] as? String, let pattern = library.pattern(named: name) else { return }
            remote.play(pattern, fromChat: true, maxLevel: DeviceProtocol.confirmedMax)
        default:
            break
        }
    }

    fileprivate func handleAuth(_ body: Any, reply: @escaping (Any?, String?) -> Void) {
        let reason = ((body as? [String: Any])?["reason"] as? String) ?? "Unlock adult mode"
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            reply(false, nil)
            return
        }
        isAuthenticating = true
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, _ in
            DispatchQueue.main.async {
                // The app becomes active again just after the prompt closes.
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.isAuthenticating = false }
                reply(ok, nil)
            }
        }
    }

    // MARK: Presenting

    /// The screen to show an alert or share sheet on. Nil when nothing can be shown right now
    /// (the app is in the background, or the top screen is closing), so callers answer at once.
    fileprivate func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let window = scenes.flatMap(\.windows).first { $0.isKeyWindow } ?? scenes.first?.windows.first
        var vc = window?.rootViewController
        while let next = vc?.presentedViewController, !next.isBeingDismissed { vc = next }
        guard let vc, vc.viewIfLoaded?.window != nil, !vc.isBeingDismissed else { return nil }
        return vc
    }

    fileprivate func share(_ url: URL) {
        guard let top = topViewController() else { return }
        let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = top.view
        top.present(sheet, animated: true)
    }
}

// The content controller keeps its handlers alive; these avoid keeping the controller alive twice.
private final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var owner: ChatController?
    init(_ owner: ChatController) { self.owner = owner }
    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let owner, owner.isTrusted(message.frameInfo) else { return }
        owner.handleDevice(message.body)
    }
}

private final class WeakReplyHandler: NSObject, WKScriptMessageHandlerWithReply {
    weak var owner: ChatController?
    init(_ owner: ChatController) { self.owner = owner }
    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let owner, owner.isTrusted(message.frameInfo) else {
            replyHandler(false, nil)
            return
        }
        owner.handleAuth(message.body, reply: replyHandler)
    }
}

// MARK: Navigation, downloads

extension ChatController: WKNavigationDelegate, WKDownloadDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload {
            decisionHandler(.download)
            return
        }
        let url = action.request.url
        let scheme = url?.scheme?.lowercased() ?? ""
        // Links to other sites open in Safari; the chat stays put.
        if action.targetFrame?.isMainFrame != false, ["http", "https"].contains(scheme), !isServer(url), let url {
            UIApplication.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        if ["tel", "mailto", "sms"].contains(scheme), let url {
            UIApplication.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(response.canShowMIMEType ? .allow : .download)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let name = suggestedFilename.isEmpty ? "download" : suggestedFilename
        let destination = folder.appendingPathComponent(name)
        downloads[ObjectIdentifier(download)] = destination
        completionHandler(destination)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let url = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        share(url) // Save to Files, Photos, AirDrop…
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads.removeValue(forKey: ObjectIdentifier(download))
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loadError = nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let e = error as NSError
        if e.code == NSURLErrorCancelled { return }
        loadError = e.localizedDescription
    }

    // The page's process was killed in the background: reload the page you were on
    // (your chat), not the home page.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if let url = webView.url, isServer(url) {
            loadError = nil
            webView.load(URLRequest(url: url))
        } else {
            load()
        }
    }
}

// MARK: alert(), confirm(), prompt(), new windows, microphone

extension ChatController: WKUIDelegate {
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        guard let top = topViewController() else { return completionHandler() }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        top.present(alert, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard let top = topViewController() else { return completionHandler(false) }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        top.present(alert, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        guard let top = topViewController() else { return completionHandler(nil) }
        let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(alert.textFields?.first?.text ?? "") })
        top.present(alert, animated: true)
    }

    // target="_blank" and window.open: open in Safari.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url {
            if isServer(url) { webView.load(action.request) } else { UIApplication.shared.open(url) }
        }
        return nil
    }

    // Talking to the chat (speech recognition) needs the microphone.
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(isTrusted(frame) ? .grant : .deny)
    }
}

// MARK: The Chat tab

struct ChatTab: View {
    @EnvironmentObject var chat: ChatController

    var body: some View {
        ZStack {
            WebViewHost(webView: chat.webView)
            if let error = chat.loadError {
                VStack(spacing: 12) {
                    Image(systemName: "wifi.exclamationmark").font(.largeTitle)
                    Text("Can't reach the chat").font(.headline)
                    Text(error).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    Text(chat.serverURL.absoluteString).font(.caption.monospaced()).foregroundStyle(.secondary)
                    Button("Try again") { chat.load() }.buttonStyle(.borderedProminent)
                }
                .padding(24)
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
                .padding()
            }
        }
    }
}

private struct WebViewHost: UIViewRepresentable {
    let webView: WKWebView
    func makeUIView(context: Context) -> WKWebView { webView }
    func updateUIView(_ view: WKWebView, context: Context) {}
}
