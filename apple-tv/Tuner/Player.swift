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

    private var startAt: Double = 0
    @Published private(set) var time: Double = 0    // seconds, films and episodes
    @Published private(set) var length: Double = 0

    func play(_ urls: [URL], startAt: Double = 0) {
        sources = urls
        sourceIndex = 0
        self.startAt = startAt
        time = 0
        length = 0
        start()
    }

    func seek(by secs: Int32) {
        if secs > 0 { player.jumpForward(secs) } else { player.jumpBackward(-secs) }
    }

    private func start() {
        guard sourceIndex < sources.count else {
            status = .failed("This channel didn’t start. The provider may be down, or your connections are all in use.")
            return
        }
        let media = VLCMedia(url: sources[sourceIndex])
        media.addOption(":network-caching=3000")
        media.addOption(":http-user-agent=VLC/3.0.20 LibVLC/3.0.20")
        if startAt > 0 { media.addOption(":start-time=\(Int(startAt))") }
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
        time = Double(player.time.intValue) / 1000
        if let l = player.media?.length.intValue, l > 0 { length = Double(l) / 1000 }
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

// Full-screen playback with a guide you can open over the picture.
// Live: up / down change channel, a click opens the guide (browse and switch while it keeps playing), left / right
// show what's on. Films: left / right skip 10 s back / 30 s on. Play/pause pauses; Menu closes the guide, then leaves.
struct PlayerView: View {
    enum Focus: Hashable { case video }

    @EnvironmentObject var app: AppModel
    @Environment(\.dismiss) private var dismiss
    @StateObject private var vlc = VLCController()
    @State private var item: PlayItem
    @State private var infoVisible = true
    @State private var infoHide: Task<Void, Never>?
    @State private var guideOpen = false
    @State private var guideGenre = ""
    @FocusState private var focus: Focus?

    init(start: PlayItem) { _item = State(initialValue: start) }

    var body: some View {
        ZStack(alignment: .bottom) {
            Color.black
            VLCSurface(controller: vlc)
            status
            // The picture's own focus target: takes the remote while the guide is closed. With the guide open it steps
            // aside so clicks and swipes reach the guide's buttons.
            if !guideOpen {
            Color.clear
                .contentShape(Rectangle())
                .focusable()
                .focused($focus, equals: .video)
                .onTapGesture { if case .live = item { openGuide() } else { vlc.togglePause(); showInfo() } }
                .onMoveCommand { dir in
                    guard !guideOpen else { return }
                    switch (item, dir) {
                    case (.live, .up): zap(-1)
                    case (.live, .down): zap(1)
                    case (.vod, .left): vlc.seek(by: -10); showInfo()
                    case (.vod, .right): vlc.seek(by: 30); showInfo()
                    default: showInfo()
                    }
                }
            }
            if guideOpen {
                MiniGuide(genre: $guideGenre, current: currentChannel) { list, i in
                    item = .live(list, i)
                    play()
                }
                .transition(.move(edge: .bottom).combined(with: .opacity))
            } else if infoVisible {
                info.allowsHitTesting(false)
            }
        }
        .ignoresSafeArea()
        .onPlayPauseCommand { vlc.togglePause(); showInfo() }
        .onExitCommand {
            // Back closes the guide, then leaves the picture: two presses at most
            if guideOpen { closeGuide() } else { dismiss() }
        }
        .onAppear {
            focus = .video
            // Opened at launch (resuming the last channel) the picture isn't in the focus system yet, so that first
            // assignment can be dropped and Back does nothing until something is pressed. Try again once it's up.
            Task {
                for _ in 0..<5 where focus == nil && !guideOpen {
                    try? await Task.sleep(nanoseconds: 200_000_000)
                    focus = .video
                }
            }
            UIApplication.shared.isIdleTimerDisabled = true
            play()
        }
        .onDisappear {
            UIApplication.shared.isIdleTimerDisabled = false
            vlc.stop()
            Store.wasWatching = false // backed out to a menu → reopens on that menu
        }
    }

    private var currentChannel: Channel? {
        if case .live(let l, let i) = item { return l[i] }
        return nil
    }

    @ViewBuilder private var status: some View {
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
    }

    @ViewBuilder private var info: some View {
        switch item {
        case .live(let list, let i):
            InfoBar(channel: list[i], position: i + 1, count: list.count)
        case .vod(let v, _):
            VodBar(item: v, time: vlc.time, length: vlc.length)
        }
    }

    private func play() {
        switch item {
        case .live(let list, let i):
            let ch = list[i]
            Store.lastChannel = ch.id
            Store.wasWatching = true // closed from here → reopens on this channel
            if app.programmes(ch).isEmpty { app.epg.want(ch, client: app.client) }
            vlc.play(ch.sources)
        case .vod(let v, let at):
            Store.wasWatching = false
            if let u = v.url { vlc.play([u], startAt: at) }
        }
        showInfo()
    }

    private func zap(_ d: Int) {
        guard case .live(let list, let i) = item, list.count > 1 else { return }
        item = .live(list, (i + d + list.count) % list.count)
        play()
    }

    // The picture's focus layer leaves the view while the guide is open, so focus can only land in the guide
    private func openGuide() {
        focus = nil
        infoVisible = false
        withAnimation { guideOpen = true }
    }

    private func closeGuide() {
        withAnimation { guideOpen = false }
        Task {
            try? await Task.sleep(nanoseconds: 150_000_000)
            focus = .video
        }
        showInfo()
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

// The guide over the picture: genre chips and a row of what's on, YouTube TV style
struct MiniGuide: View {
    private func startCard(board: [ScoreRow], items: [NowItem]) -> String? {
        let ids = genre == LiveView.scores ? board.map { $0.channel.id } : items.map { $0.channel.id }
        return current.flatMap { c in ids.first { $0 == c.id } } ?? ids.first
    }

    @EnvironmentObject var app: AppModel
    @Binding var genre: String
    let current: Channel?
    let pick: ([Channel], Int) -> Void
    @FocusState private var card: String?

    var body: some View {
        let board = app.scoreboard()
        let items: [NowItem] = genre == LiveView.favs ? app.favoriteChannels.compactMap { ch in
            app.nowNext(ch).now.map { NowItem(channel: ch, now: $0, next: app.nowNext(ch).next, genre: "", game: nil) }
        } : app.onNow(genre: genre == LiveView.scores ? "" : genre)
        var chips: [(String, String)] = [("", "On now")]
        if !board.isEmpty { chips.insert((LiveView.scores, "🏟 Scores"), at: 0) }
        if !app.favoriteChannels.isEmpty { chips.append((LiveView.favs, "★ Favourites")) }
        chips += app.genreCounts().map { ($0.0, $0.0) }
        return VStack(alignment: .leading, spacing: 10) {
            ChipRow(chips: chips, selected: $genre, followFocus: true)
            ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 30) { // not lazy: every card exists, so focus can go to the playing one
                    if genre == LiveView.scores {
                        let list = board.map { $0.channel }
                        ForEach(Array(board.enumerated()), id: \.element.id) { i, row in
                            Button { pick(list, i) } label: { GameTile(game: row.game, channel: row.channel, compact: true) }
                                .buttonStyle(.card)
                                .focused($card, equals: row.channel.id)
                                .id(row.channel.id)
                        }
                    } else {
                        let list = items.map { $0.channel }
                        ForEach(Array(items.enumerated()), id: \.element.id) { i, it in
                            Button { pick(list, i) } label: { NowCard(item: it, compact: true) }
                                .buttonStyle(.card)
                                .focused($card, equals: it.channel.id)
                                .id(it.channel.id)
                        }
                    }
                }
                .padding(.horizontal, 60).padding(.vertical, 30)
            }
            .focusSection()
            // Bring the starting card fully on screen (it was opening half off the right edge)
            .task {
                try? await Task.sleep(nanoseconds: 100_000_000)
                if let start = startCard(board: board, items: items) { proxy.scrollTo(start, anchor: .center) }
            }
            }
        }
        .padding(.bottom, 40)
        .background(LinearGradient(colors: [.clear, .black.opacity(0.85)], startPoint: .top, endPoint: .center))
        .focusSection()
        .defaultFocus($card, startCard(board: board, items: items))
        .task {
            // Once the cards are in the focus system: start on the channel that's playing, else the first card
            try? await Task.sleep(nanoseconds: 150_000_000)
            card = startCard(board: board, items: items)
        }
    }
}

struct InfoBar: View {
    @EnvironmentObject var app: AppModel
    let channel: Channel
    let position: Int
    let count: Int

    var body: some View {
        let nn = app.nowNext(channel)
        let game = nn.now.flatMap { app.sports.match(channel, $0) }
        HStack(alignment: .center, spacing: 30) {
            Logo(url: channel.logo).frame(width: 160, height: 90)
            VStack(alignment: .leading, spacing: 8) {
                Text(channel.title).font(.title2).bold().lineLimit(1)
                if let now = nn.now {
                    Text("\(now.start.formatted(date: .omitted, time: .shortened))–\(now.stop.formatted(date: .omitted, time: .shortened))  \(game?.title ?? now.title)")
                        .font(.headline).lineLimit(1)
                    if let g = game, let a = g.away, let h = g.home {
                        Text("\(g.period)  ·  \(a.name) \(a.score) – \(h.score) \(h.name)").font(.callout)
                    }
                    ProgressView(value: now.progress)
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
            Text("\(position) / \(count)\n▲▼ channels  ·  click: guide").font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.trailing)
        }
        .padding(40)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 30))
        .padding(.horizontal, 80)
        .padding(.bottom, 60)
    }
}

struct VodBar: View {
    let item: VodItem
    let time: Double
    let length: Double

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(item.kind == .episode ? "\(Titles.parse(item.seriesName).title)  ·  S\(item.season) E\(item.episode)  \(item.name)" : item.title)
                .font(.title3).bold().lineLimit(1)
            ProgressView(value: length > 0 ? min(1, time / length) : 0)
            HStack {
                Text(clock(time))
                Spacer()
                Text("◀ 10 s   ▶ 30 s")
                Spacer()
                Text(length > 0 ? "-\(clock(max(0, length - time)))" : "")
            }
            .font(.caption).foregroundStyle(.secondary).monospacedDigit()
        }
        .padding(40)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 30))
        .padding(.horizontal, 80)
        .padding(.bottom, 60)
    }
}
