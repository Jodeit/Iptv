import SwiftUI

// Tuner for Apple TV: the same profiles as the website (linked from a phone, end-to-end encrypted), a live guide,
// and VLC's engine for playback, talking to the IPTV provider directly (no proxy: there's no CORS here).
@main
struct TunerApp: App {
    @StateObject private var app = AppModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(app)
                .task { await app.start() }
                .onChange(of: scenePhase) { _, phase in
                    if phase == .active { Task { await app.refreshProfile() } }
                }
        }
    }
}

struct RootView: View {
    @EnvironmentObject var app: AppModel

    var body: some View {
        switch app.phase {
        case .starting:
            ProgressView()
        case .linking:
            LinkView()
        case .loading(let what):
            VStack(spacing: 30) {
                ProgressView()
                Text(what).font(.title3).foregroundStyle(.secondary)
            }
        case .ready:
            GuideView()
        case .failed(let message):
            VStack(spacing: 40) {
                Image(systemName: "exclamationmark.triangle").font(.system(size: 80)).foregroundStyle(.yellow)
                Text(message).font(.title3).multilineTextAlignment(.center).frame(maxWidth: 1200)
                HStack(spacing: 40) {
                    Button("Try again") { Task { await app.start() } }
                    Button("Link a different profile") { app.unlink() }
                }
            }
        }
    }
}
