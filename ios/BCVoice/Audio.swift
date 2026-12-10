import AVFoundation
import MediaPlayer

// All the sound: the audio session, push-to-talk recording, speaking replies,
// earcons, and the headset button.
//
// ## Why the app keeps running with the screen locked
//
// `UIBackgroundModes: audio` (project.yml) lets iOS keep an app alive *while
// it is playing or recording*. Between replies there is nothing to play, so a
// silent loop plays forever (`keepAlive`). That also makes us the "Now
// Playing" app, which is what routes the AirPods/headset button to us via
// MPRemoteCommandCenter. No silent loop → suspended within seconds → no button,
// no replies.
//
// `@MainActor`: every method runs on the main thread. AVFoundation callbacks
// are hopped back here, so the rest of the app never races with them.
@MainActor
final class Audio: NSObject {
    /// Headset button / mute gesture → the session decides what a press means.
    var onPress: (() -> Void)?

    private var recorder: AVAudioRecorder?
    private var voice: AVAudioPlayer?       // the lieutenant speaking
    private var voiceDone: CheckedContinuation<Void, Never>?
    private var keepAlive: AVQueuePlayer?
    private var looper: AVPlayerLooper?
    private var earcons: [Earcon: AVAudioPlayer] = [:]
    private let recURL = FileManager.default.temporaryDirectory.appendingPathComponent("ptt.wav")

    enum Earcon: CaseIterable { case start, sent, reply, error }

    /// Launch arg `-playbackOnly YES`: no microphone route at all. For a
    /// headless simulator host, whose CoreAudio blocks forever opening the
    /// Mac's mic; pair it with `-injectWav`. Never set on a phone.
    static var playbackOnly: Bool { UserDefaults.standard.bool(forKey: "playbackOnly") }

    func activate() {
        let s = AVAudioSession.sharedInstance()
        do {
            // .playAndRecord: mic and speaker in one session, so we never have
            // to switch categories from the background (iOS can refuse that).
            // .allowBluetoothHFP: AirPods mic. .allowBluetoothA2DP: better
            // playback quality when the mic isn't open. .defaultToSpeaker: the
            // loudspeaker, not the earpiece, when nothing is plugged in.
            if Self.playbackOnly {
                try s.setCategory(.playback, mode: .spokenAudio)
            } else {
                try s.setCategory(.playAndRecord, mode: .spokenAudio,
                                  options: [.allowBluetoothHFP, .allowBluetoothA2DP, .defaultToSpeaker])
            }
            try s.setActive(true)
        } catch {
            print("[audio] session: \(error)")
        }
        // A phone call or Siri interrupts us; when it ends, take the session back.
        NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification,
                                               object: s, queue: .main) { [weak self] n in
            let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            guard raw == AVAudioSession.InterruptionType.ended.rawValue else { return }
            MainActor.assumeIsolated { self?.resume() }
        }
        for e in Earcon.allCases { earcons[e] = try? AVAudioPlayer(data: Tones.wav(for: e)) }
        // Order matters: iOS decides whether we are the "Now Playing" app
        // (and so who gets the headset button) when playback starts, so the
        // remote commands and the now-playing info go first.
        setupRemote()
        nowPlaying("Bridge Commander", "")
        startKeepAlive()
    }

    private func resume() {
        try? AVAudioSession.sharedInstance().setActive(true)
        keepAlive?.play()
    }

    private func startKeepAlive() {
        // AVQueuePlayer + AVPlayerLooper = gapless loop. AVPlayer (not
        // AVAudioPlayer) because it is what iOS's Now Playing machinery is built around.
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("hush.wav")
        try? Tones.hush(seconds: 2).write(to: url)
        let q = AVQueuePlayer()
        looper = AVPlayerLooper(player: q, templateItem: AVPlayerItem(url: url))
        q.play()
        keepAlive = q
    }

    // MARK: headset button

    private func setupRemote() {
        let c = MPRemoteCommandCenter.shared()
        // A single stem press arrives as togglePlayPause; some headsets send
        // play or pause instead. All three mean "push-to-talk".
        for cmd in [c.togglePlayPauseCommand, c.playCommand, c.pauseCommand] {
            cmd.isEnabled = true
            cmd.addTarget { [weak self] _ in
                MainActor.assumeIsolated { self?.onPress?() }
                return .success
            }
        }
        // While the mic is open, an AirPods press is the system "mute" gesture
        // instead of play/pause (iOS 17+). We hear about it as a notification:
        // treat it as a press, and unmute so the next take isn't silent.
        NotificationCenter.default.addObserver(forName: AVAudioApplication.inputMuteStateChangeNotification,
                                               object: nil, queue: .main) { [weak self] n in
            let muted = n.userInfo?[AVAudioApplication.muteStateKey] as? Bool ?? false
            guard muted else { return }
            MainActor.assumeIsolated {
                try? AVAudioApplication.shared.setInputMuted(false)
                self?.onPress?()
            }
        }
    }

    /// What the lock screen shows; also what makes iOS route the button here.
    func nowPlaying(_ title: String, _ subtitle: String) {
        MPNowPlayingInfoCenter.default().nowPlayingInfo = [
            MPMediaItemPropertyTitle: title,
            MPMediaItemPropertyArtist: subtitle,
            MPNowPlayingInfoPropertyPlaybackRate: 1.0,
        ]
    }

    // MARK: recording

    static func requestMic() async -> Bool { await AVAudioApplication.requestRecordPermission() }

    func startRecording() -> Bool {
        stopSpeaking() // he talks over her: she stops
        // 16 kHz mono 16-bit PCM: what whisper wants, and what the board's own call mode sends.
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: 16000,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
        ]
        do {
            recorder = try AVAudioRecorder(url: recURL, settings: settings)
            return recorder?.record() ?? false
        } catch {
            print("[audio] record: \(error)")
            return false
        }
    }

    /// Stops and hands back the WAV and its length in seconds.
    func stopRecording() -> (Data, TimeInterval)? {
        guard let r = recorder else { return nil }
        let secs = r.currentTime
        r.stop()
        recorder = nil
        guard let d = try? Data(contentsOf: recURL) else { return nil }
        return (d, secs)
    }

    var isRecording: Bool { recorder?.isRecording ?? false }

    // MARK: playback

    func earcon(_ e: Earcon) {
        guard let p = earcons[e] else { return }
        p.currentTime = 0
        p.play()
    }

    /// Plays a WAV and returns when it has finished (or was stopped).
    func speak(_ wav: Data) async {
        stopSpeaking()
        guard let p = try? AVAudioPlayer(data: wav) else { return }
        p.delegate = self
        voice = p
        // `withCheckedContinuation` turns a callback (the delegate below) into
        // something `await`-able: the function pauses until resume() is called.
        await withCheckedContinuation { c in
            voiceDone = c
            if !p.play() { finishVoice() }
        }
    }

    func stopSpeaking() {
        voice?.stop()
        finishVoice()
    }

    private func finishVoice() {
        voice = nil
        voiceDone?.resume()
        voiceDone = nil
    }
}

extension Audio: AVAudioPlayerDelegate {
    // Called by AVFoundation on some thread; `nonisolated` + hop to main.
    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in if player === self.voice { self.finishVoice() } }
    }
}

/// Earcons are synthesized at launch — a few sine blips, no audio files to ship.
enum Tones {
    static let rate = 24000

    static func wav(for e: Audio.Earcon) -> Data {
        switch e {
        case .start: wav([(660, 0.07), (880, 0.09)])            // rising: mic open
        case .sent:  wav([(880, 0.07), (660, 0.09)])            // falling: gone
        case .reply: wav([(523, 0.06), (0, 0.03), (784, 0.10)]) // two-note chime: she's answering
        case .error: wav([(220, 0.25)])                         // low buzz
        }
    }

    /// Inaudible ±1-bit dither rather than digital zero: pure silence can be
    /// treated as "not really playing", and then we lose the headset button.
    static func hush(seconds: Double) -> Data {
        pcmWav((0..<Int(Double(rate) * seconds)).map { _ in Int16.random(in: -1...1) }, rate: rate)
    }

    /// (frequency Hz, seconds) segments; 0 Hz = silence.
    static func wav(_ segs: [(Double, Double)]) -> Data {
        var samples: [Int16] = []
        for (f, d) in segs {
            let n = Int(Double(rate) * d)
            for i in 0..<n {
                guard f > 0 else { samples.append(0); continue }
                let env = min(1, Double(i) / 200, Double(n - i) / 200) // 8 ms fade, no clicks
                samples.append(Int16(sin(2 * .pi * f * Double(i) / Double(rate)) * 0.3 * env * 32767))
            }
        }
        return pcmWav(samples, rate: rate)
    }

    static func pcmWav(_ s: [Int16], rate: Int) -> Data {
        var d = Data()
        func u32(_ v: UInt32) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
        func u16(_ v: UInt16) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
        let bytes = UInt32(s.count * 2)
        d.append(contentsOf: Array("RIFF".utf8)); u32(36 + bytes)
        d.append(contentsOf: Array("WAVEfmt ".utf8)); u32(16); u16(1); u16(1)
        u32(UInt32(rate)); u32(UInt32(rate * 2)); u16(2); u16(16)
        d.append(contentsOf: Array("data".utf8)); u32(bytes)
        s.withUnsafeBufferPointer { d.append(Data(buffer: $0)) }
        return d
    }
}
