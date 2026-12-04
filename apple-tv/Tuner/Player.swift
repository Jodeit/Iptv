import SwiftUI
import TVVLCKit
import UIKit

// VLC's engine: plays raw MPEG-TS, HLS, MKV, AVI and AC-3 / DTS audio, all on the Apple TV itself.
@MainActor
final class VLCController: ObservableObject {
    enum Status: Equatable { case idle, opening, playing, paused, failed(String), ended }

    @Published private(set) var status: Status = .idle
    let player = VLCMediaPlayer()
    private var sources: [URL] = []
    private var sourceIndex = 0
    private var openedAt = Date()
    private var timer: Timer?
    private weak var view: UIView?

    func attach(_ v: UIView) {
        view = v
        player.drawable = v
    }

    func play(_ urls: [URL]) {
        sources = urls
        sourceIndex = 0
        start()
    }

    private func start() {
        guard sourceIndex < sources.count else {
            status = .failed("This channel didn’t start. The provider may be down, or your connections are all in use.")
            return
        }
        let media = VLCMedia(url: sources[sourceIndex])
        media.addOption(":network-caching=3000")
        media.addOption(":http-user-agent=VLC/3.0.20 LibVLC/3.0.20")
        player.media = media
        player.play()
        status = .opening
        openedAt = Date()
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.poll() }
        }
    }

    private func poll() {
        let s = player.state
        if player.isPlaying {
            status = .playing
        } else if s == .paused {
            status = .paused
        } else if s == .error || ((s == .ended || s == .stopped) && status == .opening) {
            next()
        } else if s == .ended {
            status = .ended
        } else if status == .opening && Date().timeIntervalSince(openedAt) > 15 {
            next() // nothing after 15 s: try the next address
        }
    }

    private func next() {
        player.stop()
        sourceIndex += 1
        start()
    }

    func togglePause() {
        if player.isPlaying { player.pause() } else { player.play() }
    }

    func stop() {
        timer?.invalidate()
        timer = nil
        player.stop()
        status = .idle
    }
}

struct VLCSurface: UIViewRepresentable {
    let controller: VLCController
    func makeUIView(context: Context) -> UIView {
        let v = UIView()
        v.backgroundColor = .black
        controller.attach(v)
        return v
    }
    func updateUIView(_ uiView: UIView, context: Context) {}
}

// Full-screen playback. Siri Remote: up / down change channel, left / right or a click show what's on,
// play/pause pauses, Menu goes back to the guide.
struct PlayerView: View {
    let list: [Channel]
    @State var index: Int
    @EnvironmentObject var app: AppModel
    @Environment(\.dismiss) private var dismiss
    @StateObject private var vlc = VLCController()
    @State private var infoVisible = true
    @State private var infoHide: Task<Void, Never>?
    @FocusState private var focused: Bool

    private var channel: Channel { list[index] }

    var body: some View {
        ZStack(alignment: .bottom) {
            Color.black
            VLCSurface(controller: vlc)
            switch vlc.status {
            case .opening:
                ProgressView().scaleEffect(1.6).frame(maxWidth: .infinity, maxHeight: .infinity)
            case .failed(let msg):
                Text(msg).font(.title3).padding(40).background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 20))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            case .paused:
                Image(systemName: "pause.fill").font(.system(size: 120)).frame(maxWidth: .infinity, maxHeight: .infinity)
            default:
                EmptyView()
            }
            if infoVisible { InfoBar(channel: channel, epg: app.epg, position: index + 1, count: list.count) }
        }
        .ignoresSafeArea()
        .focusable()
        .focused($focused)
        .onMoveCommand { dir in
            switch dir {
            case .up: zap(-1)
            case .down: zap(1)
            default: showInfo()
            }
        }
        .onPlayPauseCommand { vlc.togglePause(); showInfo() }
        .onExitCommand {
            if infoVisible { infoVisible = false } else { dismiss() }
        }
        .onAppear {
            focused = true
            UIApplication.shared.isIdleTimerDisabled = true
            play()
        }
        .onDisappear {
            UIApplication.shared.isIdleTimerDisabled = false
            vlc.stop()
        }
    }

    private func play() {
        app.epg.want(channel, client: app.client)
        vlc.play(channel.sources)
        showInfo()
    }

    private func zap(_ d: Int) {
        guard list.count > 1 else { return }
        index = (index + d + list.count) % list.count
        play()
    }

    private func showInfo() {
        infoVisible = true
        infoHide?.cancel()
        infoHide = Task {
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            if !Task.isCancelled { infoVisible = false }
        }
    }
}

struct InfoBar: View {
    let channel: Channel
    @ObservedObject var epg: EPGStore
    let position: Int
    let count: Int

    var body: some View {
        let nn = epg.nowNext(channel)
        HStack(alignment: .center, spacing: 30) {
            Logo(url: channel.logo).frame(width: 160, height: 90)
            VStack(alignment: .leading, spacing: 8) {
                Text(channel.name).font(.title2).bold().lineLimit(1)
                if let now = nn.now {
                    Text("\(now.start.formatted(date: .omitted, time: .shortened))–\(now.stop.formatted(date: .omitted, time: .shortened))  \(now.title)")
                        .font(.headline).lineLimit(1)
                    ProgressView(value: min(1, max(0, Date().timeIntervalSince(now.start) / now.stop.timeIntervalSince(now.start))))
                    if !now.description.isEmpty {
                        Text(now.description).font(.callout).foregroundStyle(.secondary).lineLimit(2)
                    }
                }
                if let next = nn.next {
                    Text("Next \(next.start.formatted(date: .omitted, time: .shortened))  \(next.title)")
                        .font(.callout).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer()
            Text("\(position) / \(count)\n▲▼ channels").font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.trailing)
        }
        .padding(40)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 30))
        .padding(.horizontal, 80)
        .padding(.bottom, 60)
    }
}
