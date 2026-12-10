# BC Voice — iPhone push-to-talk for Bridge Commander

Native SwiftUI app: pick a lieutenant, see their main chat, press the big button or the
AirPods/headset button to talk; the lieutenant's replies are spoken back. Works with the
screen locked and the phone in a pocket.

## How it works

| Step | Route (same as the web board) |
|---|---|
| Your voice → text | `POST /api/stt/transcribe` (whisper, 16 kHz WAV) |
| Text → chat | `POST /api/feedback` with `via: "call"` (the lieutenant knows you're on voice) |
| Reply arrives | `GET /api/events` SSE `board-changed` → `GET /api/chat` |
| Reply → voice | `POST /api/tts/v1/audio/speech`, the lieutenant's own voice or the board's |

No server changes. The board has no auth; the tailnet is the boundary, so the app talks to
the board over **https on the tailnet** (`tailscale serve`), which also keeps iOS ATS happy
with no exception in Info.plist.

Background: `UIBackgroundModes: audio`, `AVAudioSession(.playAndRecord)` kept active, and an
inaudible looping player so iOS keeps the app alive and makes it the "Now Playing" app — that
is what routes the headset button here. No APNs (a free account has none).

Code map (`BCVoice/`): `BoardClient` (HTTP), `Audio` (session, record, play, earcons,
headset button), `VoiceSession` (state + push-to-talk loop), `ContentView`/`SettingsView`
(UI), `Speech` (markdown → speakable text, a port of `stripForSpeech` in `ui/js/voice.js`).

## Server side (once, on the board's machine)

```bash
tailscale serve --bg --https 8443 http://127.0.0.1:4780
tailscale serve status          # https://<machine>.<tailnet>.ts.net:8443 (tailnet only)
```

That URL goes in the app's ⚙️ → Board server. The iPhone runs Tailscale.

## Install on your iPhone (free Apple ID, re-sign every 7 days)

One-time, on the Mac:

1. **Xcode → Settings → Accounts → +** → Apple ID → sign in. A "Personal Team" appears.
2. Select it → **Manage Certificates → + → Apple Development**. (Creates the signing cert
   the script reads the Team ID from.)
3. Clone the repo: `git clone https://github.com/tonylampada/bridge-commander ~/bridge-commander`
   (`brew install xcodegen` if missing).

One-time, on the iPhone:

4. Plug it into the Mac with a cable, unlock it, tap **Trust** and enter the passcode.
5. **Settings → Privacy & Security → Developer Mode → On** → restart → confirm *Turn On*.
   (The toggle only shows up after the phone has been connected to Xcode once — if it's
   missing, open Xcode → Window → Devices and Simulators with the phone plugged in.)

Install (and every re-sign):

6. In Terminal on the Mac: `~/bridge-commander/ios/scripts/device.sh`
   - First run: macOS may ask to let `codesign` use the keychain → **Always Allow**.
   - Over SSH it asks for the Mac password to unlock the keychain.
7. First launch only, on the iPhone: **Settings → General → VPN & Device Management →**
   your Apple ID → **Trust**.
8. Open BC Voice → ⚙️ → paste `https://<machine>.<tailnet>.ts.net:8443` → Connect → allow
   the microphone.

After 7 days the app stops opening: run step 6 again (cable or same Wi-Fi). Settings survive.

## Use

- Tap the button (or press the AirPods stem / headset button): rising tone, talk. Tap/press
  again: falling tone, it's sent. A two-note chime = a reply is coming; it's spoken.
- Talking while she speaks cuts her off. 🔇 *stop* skips what's queued.
- 👥 top-left switches lieutenant; ⚙️ server URL and the speak-replies switch.

## Develop

```bash
cd ios && xcodegen generate && open BCVoice.xcodeproj
```

Simulator round trip without a mic (headless Macs hang opening the mic, hence `-playbackOnly`):

```bash
xcrun simctl launch booted br.com.pensamais.bcvoice \
  -server https://<machine>.<tailnet>.ts.net:8443 -playbackOnly YES \
  -injectWav /path/to/question.wav        # or: -injectText "olá"
```

## Not verified in the simulator

- **Headset/AirPods button.** Wired as `togglePlayPause`/`play`/`pause` when idle, and the
  iOS 17+ AirPods mute gesture while recording. The simulator confirms the app becomes the
  Now Playing item; the press itself needs a phone.
- **Locked-screen behaviour** and the AirPods mic route (`.allowBluetoothHFP`).
