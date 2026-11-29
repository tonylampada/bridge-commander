import SwiftUI

struct SettingsView: View {
    @Environment(VoiceSession.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var url = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://machine.tailnet.ts.net:8443", text: $url)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } header: {
                    Text("Board server")
                } footer: {
                    Text("The board's tailnet address. The iPhone must be on Tailscale.")
                }
                Section {
                    @Bindable var session = session
                    Toggle("Speak replies", isOn: $session.autoSpeak)
                }
                if !session.status.isEmpty {
                    Section("Status") { Text(session.status).font(.footnote) }
                }
            }
            .navigationTitle("Settings")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Connect") {
                        session.serverURL = url
                        session.connect()
                        dismiss()
                    }
                    .disabled(BoardClient(url) == nil)
                }
            }
            .onAppear { url = session.serverURL }
        }
    }
}
