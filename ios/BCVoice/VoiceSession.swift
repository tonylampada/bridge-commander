import Foundation
import Observation
import UIKit

// The app's brain: which lieutenant, the chat, and the push-to-talk loop
//
//   idle ─press→ recording ─press→ transcribing → sending → idle
//                                     (reply arrives at any time → spoken)
//
// `@Observable` (iOS 17+): SwiftUI tracks which properties each view reads
// and redraws just those views when one changes.
@MainActor
@Observable
final class VoiceSession {
    enum Phase: String { case idle, recording, transcribing, sending }

    // Persisted settings. UserDefaults is the app's small key-value store.
    var serverURL: String = UserDefaults.standard.string(forKey: "server") ?? "" {
        didSet { UserDefaults.standard.set(serverURL, forKey: "server") }
    }
    var lieutenantId: String = UserDefaults.standard.string(forKey: "lieutenant") ?? "monica" {
        didSet { UserDefaults.standard.set(lieutenantId, forKey: "lieutenant") }
    }
    var autoSpeak: Bool = UserDefaults.standard.object(forKey: "autoSpeak") as? Bool ?? true {
        didSet { UserDefaults.standard.set(autoSpeak, forKey: "autoSpeak") }
    }

    var lieutenants: [Lieutenant] = []
    var messages: [ChatMessage] = []
    var phase: Phase = .idle
    var speaking = false
    var connected = false
    var status = ""          // one line under the button
    var showSettings = false

    @ObservationIgnored private let audio = Audio()
    @ObservationIgnored private var client: BoardClient?
    @ObservationIgnored private var tts = TTSConfig()
    @ObservationIgnored private var seen = Set<String>()   // message ids already on screen
    @ObservationIgnored private var queue: [ChatMessage] = [] // replies waiting to be spoken
    @ObservationIgnored private var connection: Task<Void, Never>?

    var lieutenant: Lieutenant? { lieutenants.first { $0.id == lieutenantId } }

    func start() async {
        audio.onPress = { [weak self] in self?.press() }
        audio.activate()
        if !(await Audio.requestMic()) { status = "microphone refused — Settings → BC Voice → Microphone" }
        if BoardClient(serverURL) == nil { showSettings = true } else { connect() }
        await debugInjection()
    }

    /// (Re)connect to the server in `serverURL`: load, then follow live changes.
    func connect() {
        connection?.cancel()
        guard let c = BoardClient(serverURL) else { status = "set the server URL"; return }
        client = c
        messages = []; seen = []; queue = []
        connection = Task { [weak self] in
            // Runs until cancelled: every drop of the event stream is retried.
            while !Task.isCancelled {
                guard let self else { return }
                do {
                    try await self.load(c)
                    self.connected = true
                    for try await _ in c.boardChanges() { await self.refresh() }
                } catch {
                    if Task.isCancelled { return }
                    self.status = "offline: \(error.localizedDescription)"
                }
                self.connected = false
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }

    private func load(_ c: BoardClient) async throws {
        lieutenants = try await c.lieutenants()
        tts = try await c.ttsConfig()
        if lieutenant == nil, let first = lieutenants.first { lieutenantId = first.id }
        audio.nowPlaying(lieutenant?.name ?? lieutenantId, "Bridge Commander")
        // Whatever is already in the chat counts as heard: only new replies are spoken.
        let first = messages.isEmpty
        await refresh(speak: !first)
        if status.hasPrefix("offline") { status = "" }
    }

    func pick(_ id: String) {
        guard id != lieutenantId else { return }
        lieutenantId = id
        audio.stopSpeaking(); queue = []
        messages = []; seen = []
        audio.nowPlaying(lieutenant?.name ?? id, "Bridge Commander")
        Task { await refresh(speak: false) }
    }

    func refresh(speak: Bool = true) async {
        guard let c = client else { return }
        let lt = lieutenantId
        guard let latest = try? await c.chat(lt), lt == lieutenantId else { return }
        let fresh = latest.filter { !seen.contains($0.id) }
        seen.formUnion(latest.map(\.id))
        messages = latest
        let replies = fresh.filter { !$0.fromCaptain }
        guard speak, autoSpeak, !replies.isEmpty else { return }
        audio.earcon(.reply)
        queue += replies
        if !speaking { await drainQueue() }
    }

    // MARK: speaking

    private func drainQueue() async {
        guard let c = client else { return }
        speaking = true
        defer { speaking = false }
        while !queue.isEmpty {
            let m = queue.removeFirst()
            // Same rule as the board: the author's own voice, else the board's.
            let v = lieutenants.first { $0.name == m.author || $0.id == m.author }?.voice ?? tts.defaultVoice
            guard let voice = v else { status = "no voice configured on the board — replies stay silent"; continue }
            let text = Speech.plain(m.text)
            guard !text.isEmpty else { continue }
            do {
                let wav = try await c.speech(text, voice: voice, cfg: tts)
                if phase == .recording { continue } // he started talking meanwhile: skip it
                await audio.speak(wav)
            } catch {
                status = "speech failed: \(error.localizedDescription)"
            }
        }
    }

    func stopSpeaking() { queue = []; audio.stopSpeaking() }

    // MARK: push-to-talk

    /// The on-screen button and the headset button both land here.
    func press() {
        switch phase {
        case .idle:
            queue = []
            guard audio.startRecording() else { fail("could not start the microphone"); return }
            audio.earcon(.start)
            phase = .recording
            status = "listening…"
        case .recording:
            guard let (wav, secs) = audio.stopRecording() else { phase = .idle; return }
            guard secs > 0.4 else { phase = .idle; status = "too short — dropped"; return }
            Task { await send(wav: wav) }
        case .transcribing, .sending:
            break // busy; a press now means nothing
        }
    }

    func send(wav: Data) async {
        guard let c = client else { return fail("not connected") }
        phase = .transcribing
        status = "transcribing…"
        do {
            let text = try await c.transcribe(wav: wav, lang: tts.lang)
            guard text.contains(where: \.isLetter) else { return fail("heard nothing") }
            await send(text: text)
        } catch { fail("STT: \(error.localizedDescription)") }
    }

    func send(text: String) async {
        guard let c = client else { return fail("not connected") }
        phase = .sending
        status = "“\(text)”"
        do {
            try await c.say(lieutenantId, text)
            audio.earcon(.sent)
            phase = .idle
            await refresh()
        } catch { fail("not delivered: \(error.localizedDescription)") }
    }

    private func fail(_ why: String) {
        audio.earcon(.error)
        phase = .idle
        status = why
    }

    // MARK: simulator testing

    /// Launch arguments for driving a round trip without a microphone:
    ///   -injectWav /path/to/file.wav   transcribe that file as if recorded
    ///   -injectText "olá"              send that text as if transcribed
    /// (`-key value` launch args land in UserDefaults automatically.)
    private func debugInjection() async {
        let d = UserDefaults.standard
        guard d.string(forKey: "injectWav") != nil || d.string(forKey: "injectText") != nil else { return }
        // Give the connection a moment to load.
        for _ in 0..<50 where !connected { try? await Task.sleep(for: .milliseconds(200)) }
        if let p = d.string(forKey: "injectWav"), let wav = FileManager.default.contents(atPath: p) {
            await send(wav: wav)
        } else if let t = d.string(forKey: "injectText") {
            await send(text: t)
        }
    }
}
