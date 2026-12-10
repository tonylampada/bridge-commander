import SwiftUI

struct ContentView: View {
    // Reads the VoiceSession put in the environment by BCVoiceApp.
    // `@Bindable` lets us make two-way bindings ($session.x) to its properties.
    @Environment(VoiceSession.self) private var session

    var body: some View {
        @Bindable var session = session
        NavigationStack {
            VStack(spacing: 0) {
                ChatList(messages: session.messages, name: session.lieutenant?.name ?? session.lieutenantId)
                Divider()
                TalkButton()
                    .padding(.vertical, 16)
            }
            .navigationTitle(session.lieutenant?.name ?? session.lieutenantId)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    // A Menu over the lieutenants: tapping one switches chats.
                    Menu {
                        ForEach(session.lieutenants) { lt in
                            Button(lt.name) { session.pick(lt.id) }
                        }
                    } label: {
                        Label("Lieutenant", systemImage: "person.2")
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { session.showSettings = true } label: {
                        Image(systemName: session.connected ? "gearshape" : "exclamationmark.triangle")
                    }
                }
            }
            .sheet(isPresented: $session.showSettings) { SettingsView() }
        }
    }
}

struct ChatList: View {
    let messages: [ChatMessage]
    let name: String

    var body: some View {
        // ScrollViewReader gives us `proxy.scrollTo` to jump to the newest message.
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(messages) { m in
                        Bubble(message: m, name: name).id(m.id)
                    }
                }
                .padding()
            }
            .defaultScrollAnchor(.bottom)
            .onChange(of: messages.last?.id) { _, last in
                if let last { withAnimation { proxy.scrollTo(last, anchor: .bottom) } }
            }
        }
    }
}

struct Bubble: View {
    let message: ChatMessage
    let name: String

    var body: some View {
        let mine = message.fromCaptain
        VStack(alignment: mine ? .trailing : .leading, spacing: 2) {
            Text(mine ? "you" + (message.via == "call" ? " 🎙" : "") : message.author)
                .font(.caption2).foregroundStyle(.secondary)
            // Text(LocalizedStringKey) renders inline markdown (bold, code, links).
            Text(LocalizedStringKey(message.text))
                .padding(10)
                .background(mine ? Color.accentColor.opacity(0.2) : Color.secondary.opacity(0.12),
                            in: RoundedRectangle(cornerRadius: 12))
        }
        .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
    }
}

struct TalkButton: View {
    @Environment(VoiceSession.self) private var session

    var body: some View {
        VStack(spacing: 8) {
            Button { session.press() } label: {
                ZStack {
                    Circle().fill(color).frame(width: 120, height: 120)
                    Image(systemName: icon).font(.system(size: 44, weight: .semibold)).foregroundStyle(.white)
                }
            }
            .buttonStyle(.plain)
            .disabled(session.phase == .transcribing || session.phase == .sending)
            .accessibilityLabel(session.phase == .recording ? "Stop and send" : "Talk")

            HStack {
                Text(session.status.isEmpty ? hint : session.status)
                    .font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                if session.speaking {
                    Button("stop", systemImage: "speaker.slash") { session.stopSpeaking() }
                        .font(.footnote)
                }
            }
            .padding(.horizontal)
        }
    }

    private var hint: String { "tap or press the headset button to talk" }
    private var icon: String {
        switch session.phase {
        case .idle: session.speaking ? "speaker.wave.2.fill" : "mic.fill"
        case .recording: "stop.fill"
        case .transcribing, .sending: "ellipsis"
        }
    }
    private var color: Color {
        switch session.phase {
        case .idle: .accentColor
        case .recording: .red
        case .transcribing, .sending: .gray
        }
    }
}
