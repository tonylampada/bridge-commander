import Foundation

// Everything the app says to the Bridge Commander server, and nothing else.
// The routes are the same ones the web board uses (ui/js/api.js, call.js):
//
//   GET  /api/lieutenants            who can be talked to (+ each one's voice)
//   GET  /api/config                 the TTS lang/params and the board's default voice
//   GET  /api/chat?target=…&limit=N  the newest N messages of a main chat
//   POST /api/feedback               the captain says something (via: "call")
//   GET  /api/events                 server-sent events; "board-changed" = refetch
//   POST /api/stt/transcribe         whisper, proxied by the board
//   POST /api/tts/v1/audio/speech    the TTS engine, proxied by the board
//
// The board has no auth of its own: the network is the boundary, so the app
// talks to it over the tailnet only (see ios/README.md).

struct Lieutenant: Decodable, Identifiable, Hashable {
    let id: String
    let name: String
    let voice: String?
}

struct ChatMessage: Decodable, Identifiable, Hashable {
    let author: String
    let text: String
    let ts: String
    let via: String?
    // The server has no message id; author + timestamp is unique enough.
    var id: String { ts + "|" + author }
    var fromCaptain: Bool { author == "user" }
}

/// The bits of /api/config the app needs.
struct TTSConfig: Sendable {
    var lang = "pt"
    var defaultVoice: String?
    var params: Data?   // engine knobs, kept as raw JSON and passed back untouched
}

struct BoardError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

// `Sendable` = safe to pass between concurrency domains. A struct of
// immutable values is, so the compiler can check it for us.
struct BoardClient: Sendable {
    let base: URL

    init?(_ string: String) {
        let s = string.trimmingCharacters(in: .whitespaces)
        guard let u = URL(string: s.hasSuffix("/") ? String(s.dropLast()) : s),
              u.scheme == "https" || u.scheme == "http", u.host != nil else { return nil }
        base = u
    }

    private func url(_ path: String) -> URL { URL(string: base.absoluteString + path)! }

    // `async throws`: the caller `await`s it and handles failures with try/catch.
    private func get(_ path: String) async throws -> Data {
        let (data, r) = try await URLSession.shared.data(from: url(path))
        try check(r, data)
        return data
    }

    private func check(_ r: URLResponse, _ data: Data) throws {
        guard let h = r as? HTTPURLResponse else { return }
        guard (200..<300).contains(h.statusCode) else {
            let body = String(data: data.prefix(200), encoding: .utf8) ?? ""
            throw BoardError(message: "HTTP \(h.statusCode) \(body)")
        }
    }

    func lieutenants() async throws -> [Lieutenant] {
        struct Wrap: Decodable { let lieutenants: [Lieutenant] }
        return try JSONDecoder().decode(Wrap.self, from: await get("/api/lieutenants")).lieutenants
    }

    func ttsConfig() async throws -> TTSConfig {
        // `params` is free-form engine knobs, so plain JSONSerialization
        // instead of Codable: we pass it back to the engine untouched.
        let obj = try JSONSerialization.jsonObject(with: await get("/api/config")) as? [String: Any]
        let tts = obj?["tts"] as? [String: Any]
        return TTSConfig(lang: tts?["lang"] as? String ?? "pt",
                         defaultVoice: tts?["voice"] as? String,
                         params: (tts?["params"]).flatMap { try? JSONSerialization.data(withJSONObject: $0) })
    }

    func chat(_ lt: String, limit: Int = 40) async throws -> [ChatMessage] {
        struct Wrap: Decodable { let messages: [ChatMessage] }
        let target = "lieutenant:\(lt)".addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed)!
        return try JSONDecoder().decode(Wrap.self, from: await get("/api/chat?target=\(target)&limit=\(limit)")).messages
    }

    /// Post as the captain. `via: "call"` tells the lieutenant he is on a
    /// voice channel and the reply will be spoken back — same as the board's 📞.
    func say(_ lt: String, _ text: String) async throws {
        var req = URLRequest(url: url("/api/feedback"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "target": "lieutenant:\(lt)", "text": text, "attachments": [], "via": "call",
        ])
        let (data, r) = try await URLSession.shared.data(for: req)
        try check(r, data)
    }

    /// Whisper. `wav` is a 16 kHz mono 16-bit file, what the web call mode sends too.
    func transcribe(wav: Data, lang: String) async throws -> String {
        let boundary = "bc-\(UUID().uuidString)"
        var body = Data()
        func field(_ name: String, _ value: String) {
            body.append("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n\(value)\r\n".data(using: .utf8)!)
        }
        field("language", lang)
        body.append("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"ptt.wav\"\r\nContent-Type: audio/wav\r\n\r\n".data(using: .utf8)!)
        body.append(wav)
        body.append("\r\n--\(boundary)--\r\n".data(using: .utf8)!)

        var req = URLRequest(url: url("/api/stt/transcribe"))
        req.httpMethod = "POST"
        req.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        let (data, r) = try await URLSession.shared.upload(for: req, from: body)
        try check(r, data)
        struct Out: Decodable { let text: String }
        return try JSONDecoder().decode(Out.self, from: data).text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// TTS as one WAV (no `stream: true`): simpler than the web's streaming
    /// player and AVAudioPlayer plays it directly. Costs the time-to-first-sound.
    func speech(_ text: String, voice: String, cfg: TTSConfig) async throws -> Data {
        var payload: [String: Any] = ["input": text, "voice": voice]
        if let p = cfg.params, let obj = try? JSONSerialization.jsonObject(with: p) { payload["params"] = obj }
        var req = URLRequest(url: url("/api/tts/v1/audio/speech"))
        req.httpMethod = "POST"
        req.timeoutInterval = 120
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (data, r) = try await URLSession.shared.data(for: req)
        try check(r, data)
        return data
    }

    /// Server-sent events: yields once per "board-changed". The stream ends
    /// (throws) when the connection drops; the caller reconnects.
    func boardChanges() -> AsyncThrowingStream<Void, Error> {
        let u = url("/api/events")
        return AsyncThrowingStream { cont in
            let task = Task {
                do {
                    var req = URLRequest(url: u)
                    req.timeoutInterval = 3600 // the server pings; this is just "not forever"
                    let (bytes, r) = try await URLSession.shared.bytes(for: req)
                    try check(r, Data())
                    // SSE is line-based: "event: <name>" then "data: …" then a blank line.
                    for try await line in bytes.lines where line == "event: board-changed" {
                        cont.yield(())
                    }
                    cont.finish()
                } catch { cont.finish(throwing: error) }
            }
            cont.onTermination = { _ in task.cancel() }
        }
    }
}
