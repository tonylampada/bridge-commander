import SwiftUI

// The app's entry point. `@main` tells Swift this struct starts the program;
// `App` + `WindowGroup` is SwiftUI's way of saying "one window with this view".
@main
struct BCVoiceApp: App {
    // `@State` on an App/View owns the object for the app's lifetime.
    // VoiceSession is `@Observable`, so any view reading its properties
    // redraws automatically when they change — no manual notifications.
    @State private var session = VoiceSession()

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environment(session) // hands it to every view below
                .task { await session.start() } // runs once when the window appears
        }
    }
}
