import SwiftUI

// What's being played: a live channel within a list (so up/down can change channel), or a film or episode
enum PlayItem: Identifiable {
    case live([Channel], Int)
    case vod(VodItem, startAt: Double)
    var id: String {
        switch self {
        case .live(let l, let i): return "live:\(l[i].id)"
        case .vod(let v, let t): return "vod:\(v.id)@\(t)"
        }
    }
}

final class Playback: ObservableObject {
    @Published var item: PlayItem?
}

// Tabs along the top, like the Apple TV's own apps: Search, Live, Movies, Shows, Channels, Settings
struct MainView: View {
    @EnvironmentObject var app: AppModel
    @StateObject private var playback = Playback()
    @State private var tab = Store.lastTab // opens where you left off (Live the first time)
    @ObservedObject private var siri = SiriRouter.shared

    var body: some View {
        TabView(selection: $tab) {
            SearchView().tabItem { Image(systemName: "magnifyingglass") }.tag(0)
            LiveView().tabItem { Text("Live") }.tag(1)
            VodView(kind: .movie).tabItem { Text("Movies") }.tag(2)
            VodView(kind: .series).tabItem { Text("Shows") }.tag(3)
            GuideView().tabItem { Text("Channels") }.tag(4)
            SettingsView().tabItem { Text("Settings") }.tag(5)
        }
        .environmentObject(playback)
        .fullScreenCover(item: $playback.item) { item in
            PlayerView(start: item).environmentObject(app)
        }
        .onAppear {
            let asked = siri.ask != nil
            handleSiri()
            if !asked { resumeLast() } else { Self.resumed = true }
        }
        .onChange(of: siri.ask) { _, _ in handleSiri() }
        .onChange(of: tab) { _, t in Store.lastTab = t }
    }

    // Like a cable box: the app opens where you left off, once per launch, unless Siri asked for something: on the
    // channel if one was playing when the app was closed, otherwise on the tab you were on.
    private static var resumed = false
    private func resumeLast() {
        guard !Self.resumed else { return }
        Self.resumed = true
        guard Store.resumeLast, Store.wasWatching, playback.item == nil, let id = Store.lastChannel,
              let i = app.channels.firstIndex(where: { $0.id == id }) else { return }
        playback.item = .live(app.channels, i)
    }

    // A Siri request (SiriIntents.swift): tune to the channel, or open Search with the words
    private func handleSiri() {
        guard let ask = siri.ask else { return }
        siri.ask = nil
        switch ask {
        case .search(let q):
            playback.item = nil
            tab = 0
            siri.search = q
        case .play(let id):
            let list = app.channels
            let spoken = id.hasPrefix("say:") ? String(id.dropFirst(4)) : ""
            let target = list.first { $0.id == id } ?? ChannelFinder.find(spoken, in: list, favorites: app.favorites).first
            if let ch = target, let i = list.firstIndex(of: ch) {
                playback.item = .live(list, i)
            } else {
                playback.item = nil
                tab = 0
                siri.search = spoken
            }
        }
    }
}

// A row of filter chips that select on focus (browsing previews as you move, like the website's TV view)
struct ChipRow: View {
    let chips: [(String, String)] // key, label
    @Binding var selected: String
    var followFocus = false // switch on focus (live rows) instead of on click
    var jump = 0            // bump it to bring focus back to the selected chip (Back from the grid below)
    @FocusState private var focused: String?
    @State private var settle: Task<Void, Never>?
    @Environment(\.liveFocus) private var liveFocus

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 20) { // not lazy, so the selected chip can always take focus
                ForEach(chips, id: \.0) { c in
                    Button { selected = c.0 } label: { ChipLabel(text: c.1, selected: c.0 == selected) }
                    .buttonStyle(.bordered)
                    .tint(c.0 == selected ? .accentColor : nil)
                    .focused($focused, equals: c.0)
                }
            }
            .padding(.horizontal, 60)
            .padding(.vertical, 12)
        }
        .fixedSize(horizontal: false, vertical: true)
        .focusSection()
        // Coming up from the grid lands on the chip that's showing, not whichever sits above
        .defaultFocus($focused, selected)
        // Like a cable guide: resting on a chip switches the row below, no click needed. Passing over chips on the way
        // to another one doesn't, so moving along the row stays quick.
        .onChange(of: focused) { old, key in
            if (old == nil) != (key == nil) { liveFocus?.focus(key != nil) }
            settle?.cancel()
            // .defaultFocus only covers the first focus; moving up into the row lands on whichever chip is above the
            // card, so entering from outside (old == nil) is sent on to the selected chip
            if old == nil, let key, key != selected, chips.contains(where: { $0.0 == selected }) {
                focused = selected
                return
            }
            guard followFocus, let key, key != selected else { return }
            settle = Task {
                try? await Task.sleep(nanoseconds: 450_000_000)
                if !Task.isCancelled { selected = key }
            }
        }
        .onChange(of: jump) { _, _ in focused = selected }
    }
}

// The tab bar hands focus straight to the cards, skipping the chip row (.defaultFocus and prefersDefaultFocus don't
// change that), so the Live screen watches where focus is: a card taking focus while nothing on the screen had it
// (coming down from the tab bar) sends it on to the selected chip. Moving between cards, down from the chips, and
// coming back from the player (which returns to the card you played) are left alone.
@MainActor final class LiveFocus {
    var inside = 0 // the chip row and cards that have focus right now (one, except mid-move)
    var left = Date.distantPast  // when one last lost focus: a move inside the screen gains the next one at once
    var quiet = Date.distantPast // no redirect until then (the player closing)
    var toChips: () -> Void = {}

    func focus(_ on: Bool) {
        let now = Date()
        if on {
            if inside == 0, now.timeIntervalSince(left) > 0.3, now > quiet { toChips() }
            inside += 1
        } else {
            inside = max(0, inside - 1)
            left = now
        }
    }
}

private struct LiveFocusKey: EnvironmentKey { static let defaultValue: LiveFocus? = nil }
extension EnvironmentValues {
    var liveFocus: LiveFocus? { get { self[LiveFocusKey.self] } set { self[LiveFocusKey.self] = newValue } }
}

// On a card's label: tells the Live screen when the card takes or loses focus
struct ReportsFocus: ViewModifier {
    @Environment(\.isFocused) private var isFocused
    @Environment(\.liveFocus) private var liveFocus
    func body(content: Content) -> some View {
        content.onChange(of: isFocused) { _, f in liveFocus?.focus(f) }
    }
}

// A chip's text: dark on the white focused pill (the tint made it white on white), bold when it's the selected one
struct ChipLabel: View {
    let text: String
    let selected: Bool
    @Environment(\.isFocused) private var isFocused

    var body: some View {
        Text(text).font(.callout).fontWeight(selected ? .bold : .regular).lineLimit(1).fixedSize()
            .foregroundStyle(isFocused ? Color.black : Color.primary)
    }
}

// ---------- Live: what's on now, by genre, and the scoreboard ----------
struct LiveView: View {
    @EnvironmentObject var app: AppModel
    @EnvironmentObject var playback: Playback
    @State private var genre = ""
    @State private var chose = false
    @State private var toChips = 0
    @State private var focusWatch = LiveFocus()

    static let scores = "__scores", favs = "__favs"

    var body: some View {
        let board = app.scoreLines() // every game; the ones on your channels play
        let counts = app.genreCounts()
        var chips: [(String, String)] = []
        if !board.isEmpty { chips.append((Self.scores, "🏟 Scoreboard \(board.count)")) }
        chips.append(("", "On now"))
        if !app.favoriteChannels.isEmpty { chips.append((Self.favs, "★ Favourites")) }
        chips += counts.map { ($0.0, "\($0.0) \($0.1)") }
        return VStack(alignment: .leading, spacing: 0) {
            ChipRow(chips: chips, selected: $genre, followFocus: true, jump: toChips)
            if !app.guideState.isEmpty {
                Text(app.guideState).font(.caption).foregroundStyle(.secondary).padding(.horizontal, 60)
            }
            Group {
                if genre == Self.scores {
                    ScoreGrid(board: board) { ch in play(ch, in: board.compactMap(\.channel)) }
                } else if genre == Self.favs {
                    ChannelList(channels: app.favoriteChannels) { ch, list in play(ch, in: list) }
                } else {
                    NowList(items: app.onNow(genre: genre)) { ch, list in play(ch, in: list) }
                }
            }
            // Back from anywhere in the grid jumps up to the categories (Scoreboard, On now, Sports…) in one press
            .onExitCommand { toChips += 1 }
        }
        .environment(\.liveFocus, focusWatch)
        .onChange(of: genre) { _, _ in focusWatch.inside = 1 } // the old cards go without saying; the chip has focus
        .onChange(of: playback.item == nil) { _, _ in focusWatch.quiet = Date().addingTimeInterval(2) }
        .onAppear {
            if !chose && !board.isEmpty { genre = Self.scores }; chose = true
            focusWatch.toChips = { toChips += 1 }
        }
    }

    private func play(_ ch: Channel, in list: [Channel]) {
        let i = list.firstIndex(of: ch) ?? 0
        playback.item = .live(list.isEmpty ? [ch] : list, i)
    }
}

struct NowList: View {
    @EnvironmentObject var app: AppModel
    let items: [NowItem]
    let play: (Channel, [Channel]) -> Void

    var body: some View {
        if items.isEmpty {
            Text(app.guideState.isEmpty ? "Nothing in the guide for this right now." : "Waiting for the guide…")
                .foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ScrollView {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 400), spacing: 30)], spacing: 30) {
                    ForEach(items) { it in
                        Button { play(it.channel, items.map(\.channel)) } label: { NowCard(item: it).modifier(ReportsFocus()) }
                            .buttonStyle(.card)
                    }
                }
                .padding(.horizontal, 60).padding(.vertical, 20)
            }
        }
    }
}

struct NowCard: View {
    let item: NowItem
    var compact = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 16) {
                Logo(url: item.channel.logo).frame(width: 90, height: 50)
                Text(item.channel.title).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                Spacer()
                if item.game?.state == "in" { Text("LIVE").font(.caption2).bold().padding(.horizontal, 8).background(.red, in: Capsule()) }
            }
            Text(item.title).font(compact ? .callout : .headline).lineLimit(2)
            if let g = item.game, !g.detail.isEmpty || g.away != nil {
                Text([g.detail, g.away.map { "\($0.score)–\(g.home?.score ?? "")" } ?? ""].filter { !$0.isEmpty && $0 != "–" }.joined(separator: " · "))
                    .font(.caption).foregroundStyle(.secondary)
            } else {
                Text("until \(item.now.stop.formatted(date: .omitted, time: .shortened))\(item.next.map { "  ·  next \($0.title)" } ?? "")")
                    .font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            ProgressView(value: item.now.progress)
        }
        .padding(20)
        .frame(width: compact ? 400 : nil, height: compact ? 190 : 190, alignment: .topLeading)
    }
}

// The scoreboard, a section per sport, with a rail of sport icons down the left: landing on an icon scrolls to that
// sport, so a long night of games is a few presses from end to end.
struct ScoreGrid: View {
    let board: [ScoreLine]
    let play: (Channel) -> Void
    @FocusState private var rail: String?
    @FocusState private var tile: String?
    @State private var showing = ""

    static func icon(_ sport: String) -> String {
        switch sport {
        case "Football": return "football.fill"
        case "Basketball": return "basketball.fill"
        case "Baseball": return "baseball.fill"
        case "Hockey": return "hockey.puck.fill"
        case "Soccer": return "soccerball"
        case "Golf": return "figure.golf"
        default: return "sportscourt.fill"
        }
    }

    // The rail's label for a league
    static func short(_ league: String) -> String {
        ["College Football": "NCAAF", "Men's College Basketball": "NCAAM", "Women's College Basketball": "NCAAW",
         "Premier League": "EPL", "Champions League": "UCL", "Europa League": "UEL", "Nations League": "UNL",
         "PGA Tour": "PGA", "LPGA Tour": "LPGA"][league] ?? league
    }

    var body: some View {
        // A section per league (NFL, College Football, NBA…), in the board's order
        var sports: [String] = []
        var sportOf: [String: String] = [:]
        for r in board where !sports.contains(r.game.league) { sports.append(r.game.league); sportOf[r.game.league] = r.game.sport }
        return ScrollViewReader { proxy in
            HStack(alignment: .top, spacing: 0) {
                if sports.count > 1 {
                    // Its own reader and ids: sharing the sections' ids, scrolling to a league could scroll the rail
                    // instead, pushing the leagues above it (NBA…) out of sight
                    ScrollViewReader { railProxy in
                    ScrollView {
                        VStack(spacing: 18) {
                            ForEach(sports, id: \.self) { sport in
                                let n = board.filter { $0.game.league == sport }.count
                                Button { showing = sport; withAnimation { proxy.scrollTo("section-" + sport, anchor: .top) } } label: {
                                    VStack(spacing: 6) {
                                        Image(systemName: Self.icon(sportOf[sport] ?? "")).font(.system(size: 40))
                                        Text("\(Self.short(sport)) \(n)").font(.caption2).lineLimit(1).fixedSize()
                                    }
                                    .frame(width: 150, height: 110)
                                    .modifier(ReportsFocus())
                                }
                                .buttonStyle(.card)
                                .opacity(showing == sport || rail == sport ? 1 : 0.6)
                                .focused($rail, equals: sport)
                                .id("rail-" + sport)
                            }
                        }
                        .padding(.vertical, 30).padding(.leading, 60).padding(.trailing, 20)
                    }
                    // Keeps the league you're on in view, the rail starting at the top
                    .onChange(of: showing) { _, sport in
                        withAnimation { railProxy.scrollTo("rail-" + sport, anchor: .center) }
                    }
                    }
                    .frame(width: 240)
                    .focusSection()
                    .defaultFocus($rail, showing.isEmpty ? sports.first : showing)
                }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 24) {
                        ForEach(sports, id: \.self) { sport in
                            HStack(spacing: 14) {
                                Image(systemName: Self.icon(sportOf[sport] ?? ""))
                                Text(sport)
                            }
                            .font(.title3).bold().id("section-" + sport)
                            LazyVGrid(columns: [GridItem(.adaptive(minimum: 460), spacing: 30)], spacing: 40) {
                                ForEach(board.filter { $0.game.league == sport }) { row in
                                    Button { if let ch = row.channel { play(ch) } } label: { GameTile(game: row.game, channel: row.channel).modifier(ReportsFocus()) }
                                        .buttonStyle(.card)
                                        .focused($tile, equals: row.id)
                                }
                            }
                            // Room for a focused tile to grow without touching the heading above or the next league's
                            .padding(.top, 6).padding(.bottom, 30)
                        }
                    }
                    .padding(.leading, sports.count > 1 ? 20 : 60).padding(.trailing, 60).padding(.vertical, 30)
                }
                .focusSection()
            }
            // The rail follows the game you're on
            .onChange(of: tile) { _, id in
                if let id, let r = board.first(where: { $0.id == id }) { showing = r.game.league }
            }
            // Resting on an icon brings its sport to the top
            .onChange(of: rail) { _, sport in
                guard let sport else { return }
                showing = sport
                withAnimation { proxy.scrollTo("section-" + sport, anchor: .top) }
            }
        }
    }
}

struct GameTile: View {
    let game: Game
    let channel: Channel? // nil: none of your channels is showing it, so the tile is just the score
    var compact = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if game.leaders.isEmpty, let a = game.away, let h = game.home {
                side(a, ahead: lead(a, h))
                side(h, ahead: lead(h, a))
            } else {
                Text(game.title).font(.headline).lineLimit(1)
                ForEach(Array(game.leaders.enumerated()), id: \.offset) { _, p in
                    HStack { Text(p.0).frame(width: 50, alignment: .leading); Text(p.1).lineLimit(1); Spacer(); Text(p.2).bold() }.font(.caption)
                }
            }
            HStack(spacing: 12) {
                Text(game.period).font(.caption).bold().foregroundStyle(game.when == .live ? .red : .secondary)
                Spacer()
                if let channel {
                    Logo(url: channel.logo).frame(width: 60, height: 34)
                    Text(channel.title).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                } else {
                    Text("Not on your channels").font(.caption2).foregroundStyle(.tertiary).lineLimit(1)
                }
            }
        }
        .padding(20)
        .frame(width: compact ? 400 : nil, height: compact ? 190 : 190, alignment: .topLeading)
    }

    private func lead(_ a: Team, _ b: Team) -> Bool {
        if a.won { return true }
        guard game.when == .live || game.when == .final, let x = Int(a.score), let y = Int(b.score) else { return false }
        return x > y
    }

    private func side(_ t: Team, ahead: Bool) -> some View {
        HStack(spacing: 14) {
            AsyncImage(url: t.logo) { $0.resizable().scaledToFit() } placeholder: { Color.clear }.frame(width: 40, height: 40)
            // Long names ("12 Notre Dame", "Golden Knights") shrink a little rather than end in "…"
            Text((t.rank > 0 ? "\(t.rank) " : "") + t.name).font(.headline).fontWeight(ahead ? .heavy : .regular).lineLimit(1)
                .minimumScaleFactor(0.7)
            Spacer()
            Text(t.score).font(.title3).fontWeight(ahead ? .heavy : .regular).monospacedDigit()
        }
    }
}

// A plain list of channels with now / next (favourites, a provider folder)
struct ChannelList: View {
    @EnvironmentObject var app: AppModel
    let channels: [Channel]
    let play: (Channel, [Channel]) -> Void

    var body: some View {
        ScrollView {
            LazyVStack(spacing: 12) {
                ForEach(channels) { ch in
                    Button { play(ch, channels) } label: { ChannelRow(channel: ch, favorite: app.isFavorite(ch)) }
                        .onAppear { if app.programmes(ch).isEmpty { app.epg.want(ch, client: app.client) } }
                }
            }
            .padding(.horizontal, 60).padding(.vertical, 20)
        }
    }
}

// ---------- Settings: profile, playlist, unlink ----------
struct SettingsView: View {
    @EnvironmentObject var app: AppModel
    @State private var resumeLast = Store.resumeLast

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 30) {
                if !app.accountName.isEmpty {
                    Text("Signed in as \(app.accountName)").font(.headline)
                }
                Text("Profile").font(.title3).bold()
                if app.profiles.count > 1 {
                    ForEach(app.profiles) { p in
                        Button { Task { await app.switchProfile(token: p.token, name: p.name) } } label: {
                            HStack { Text(p.name); Spacer(); if p.name == app.profileName { Image(systemName: "checkmark") } }
                        }
                    }
                } else {
                    Text(app.profileName).foregroundStyle(.secondary)
                }
                if app.playlists.count > 1 {
                    Text("Playlist").font(.title3).bold()
                    ForEach(app.playlists) { p in
                        Button { Task { await app.open(p) } } label: {
                            HStack { Text(p.name); Spacer(); if p == app.playlist { Image(systemName: "checkmark") } }
                        }
                    }
                }
                Toggle("Open on the last channel watched", isOn: $resumeLast)
                    .onChange(of: resumeLast) { _, on in Store.resumeLast = on }
                Button("Reload channels and guide") { if let p = app.playlist { Task { await app.open(p) } } }
                Button("Unlink this Apple TV", role: .destructive) { app.unlink() }
                Text("Tuner for Apple TV \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")")
                    .font(.caption).foregroundStyle(.secondary)
            }
            .frame(maxWidth: 1000, alignment: .leading)
            .padding(60)
        }
    }
}
