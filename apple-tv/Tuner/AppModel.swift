import Combine
import Foundation
import SwiftUI

// A programme airing now on one of your channels, with its kind and (for sport) the game it is
struct NowItem: Identifiable, Hashable {
    let channel: Channel
    let now: Programme
    let next: Programme?
    let genre: String
    let game: Game?
    var id: String { channel.id }
    var title: String { game?.title ?? now.title }
}

@MainActor
final class AppModel: ObservableObject {
    static weak var shared: AppModel? // for Siri's channel lookups (SiriIntents.swift)
    enum Phase: Equatable { case starting, linking, loading(String), ready, failed(String) }

    @Published var phase: Phase = .starting
    @Published private(set) var profileName = Store.profileName
    @Published private(set) var accountName = ""
    @Published private(set) var profiles: [ProfileRef] = []
    @Published private(set) var playlists: [Playlist] = []
    @Published private(set) var playlist: Playlist?
    @Published private(set) var favorites: Set<String> = []
    // Live
    @Published private(set) var channels: [Channel] = []     // tidied: filtered, local stations, one per station
    @Published private(set) var groups: [Category] = []      // the provider's folders that still have channels
    @Published private(set) var guide: [String: [Programme]] = [:]
    @Published private(set) var guideState = "Loading the guide…"
    @Published private(set) var tick = Date()                // moves once a minute so "now" rows refresh
    let epg = EPGStore()
    let sports = Sports()
    // Movies and shows
    @Published private(set) var vod: [VodKind: VodShelf] = [:]
    private(set) var progress: [String: (t: Double, d: Double)] = [:]

    private(set) var client: XtreamClient?
    private var doc: ProfileDoc?
    var tmdbKey: String { doc?.tmdbKey ?? "" }
    private var lastPull = Date.distantPast
    private var timer: Timer?
    private var bag: Set<AnyCancellable> = []

    init() {
        AppModel.shared = self
        // Scores and per-channel guide data repaint whatever shows them
        sports.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() }.store(in: &bag)
        epg.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() }.store(in: &bag)
        timer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.tick = Date()
                self?.sports.wantAll()
            }
        }
    }

    // ---------- Profile ----------
    func start() async {
        guard let token = Store.token else { phase = .linking; return }
        phase = .loading("Opening your profile…")
        do {
            await refreshAccount()
            try await pull(token: Store.token ?? token)
            let pick = playlists.first { $0.key == Store.playlistKey } ?? playlists.first { $0.url == doc?.lastURL } ?? playlists.first
            guard let pick else {
                phase = .failed("“\(profileName)” has no Xtream playlists yet. Add one on your phone (Settings → Sources), then try again.")
                return
            }
            await open(pick)
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    // A phone sent its profile (and, when it's signed in, its account session)
    func linked(token: String, name: String, session: String?) async {
        Store.token = token
        Store.profileName = name
        Store.playlistKey = nil
        Keychain.set("session", session)
        profileName = name
        await start()
    }

    func unlink() {
        Store.token = nil
        Store.profileName = ""
        Store.playlistKey = nil
        Keychain.set("session", nil)
        profileName = ""
        accountName = ""
        profiles = []
        client = nil
        channels = []
        phase = .linking
    }

    // Signed-in account: every profile on it, so the TV can switch between them. A dead session falls back to the
    // single linked profile.
    private func refreshAccount() async {
        guard let session = Keychain.get("session") else { return }
        do {
            guard let acct = try await SyncAPI.accountProfiles(session: session) else {
                Keychain.set("session", nil)
                accountName = ""
                profiles = []
                return
            }
            accountName = acct.name
            profiles = acct.profiles
            if let t = Store.token, !acct.profiles.contains(where: { $0.token == t }), let first = acct.profiles.first {
                Store.token = first.token
                Store.profileName = first.name
                profileName = first.name
            }
        } catch { /* offline: keep what we have */ }
    }

    func switchProfile(token: String, name: String) async {
        Store.token = token
        Store.profileName = name
        Store.playlistKey = nil
        profileName = name
        await start()
    }

    private func pull(token: String) async throws {
        let keys = try ProfileKeys(token: token)
        guard let remote = try await SyncAPI.profile(id: keys.id) else {
            throw NSError(domain: "Tuner", code: 404, userInfo: [NSLocalizedDescriptionKey: "This profile was deleted on another device. Link a different one."])
        }
        let d = try ProfileDoc(data: keys.decrypt(remote.data))
        doc = d
        lastPull = Date()
        playlists = d.playlists.filter { XtreamAccount(playlistURL: $0.url) != nil }
        favorites = d.favorites
        progress = d.progress
    }

    // Back on screen: pick up what changed on the phone (at most every few minutes)
    func refreshProfile() async {
        guard phase == .ready, let token = Store.token, Date().timeIntervalSince(lastPull) > 180 else { return }
        await refreshAccount()
        try? await pull(token: token)
    }

    // ---------- Playlist ----------
    // Opens on the channel list saved last time, so the app (and the channel you were watching) is up in a second or
    // two; signing in and the fresh list follow in the background. With nothing saved it waits, as before.
    func open(_ p: Playlist) async {
        guard let account = XtreamAccount(playlistURL: p.url) else { return }
        let c = XtreamClient(account: account)
        if let saved = ChannelCache.load(key: p.key), !saved.isEmpty {
            show(saved, client: c, playlist: p)
            Task { await refresh(c, p) }
            return
        }
        phase = .loading("Signing in to \(p.name)…")
        do {
            show(try await fetch(c, status: true), client: c, playlist: p)
        } catch {
            phase = .failed("\(p.name): \(error.localizedDescription)")
        }
    }

    private func fetch(_ c: XtreamClient, status: Bool) async throws -> [Channel] {
        try await c.login()
        if status { phase = .loading("Loading channels…") }
        _ = try await c.liveCategories()
        let raw = try await c.liveChannels(category: nil)
        let filter = doc?.contentFilter ?? ContentFilter(nil)
        var list = raw.filter { filter.keepsLive($0.group) }
        if filter.localOnly { list = Normalize.localFilter(list, home: filter.market.isEmpty ? Normalize.defaultMarket : filter.market) }
        if filter.dedupe { list = Normalize.dedupe(list, favorites: favorites) }
        if let key = Store.playlistKey ?? playlist?.key { ChannelCache.save(list, key: key) }
        return list
    }

    private func show(_ list: [Channel], client c: XtreamClient, playlist p: Playlist) {
        client = c
        playlist = p
        Store.playlistKey = p.key
        setChannels(list)
        epg.reset()
        guide = [:]
        vod = [.movie: VodShelf(kind: .movie), .series: VodShelf(kind: .series)]
        phase = .ready
        sports.wantAll()
        loadGuide()
    }

    private func setChannels(_ list: [Channel]) {
        channels = list
        TunerShortcuts.updateAppShortcutParameters() // Siri learns this playlist's channel names
        var seen = Set<String>()
        groups = list.compactMap { ch in seen.insert(ch.group).inserted ? Category(id: ch.group, name: ch.group) : nil }
    }

    // The saved list was shown; swap in the provider's current one quietly (the guide reloads if channels changed)
    private func refresh(_ c: XtreamClient, _ p: Playlist) async {
        guard let fresh = try? await fetch(c, status: false), !fresh.isEmpty, playlist?.key == p.key else { return }
        if fresh.map(\.id) != channels.map(\.id) || fresh.map(\.epgID) != channels.map(\.epgID) {
            setChannels(fresh)
            loadGuide()
        }
    }

    // The whole guide in one go (xmltv.php), so "On now" can group every channel by what's airing
    private func loadGuide() {
        guard let client else { return }
        guideState = "Loading the guide…"
        let ids = Set(channels.map(\.epgID).filter { !$0.isEmpty })
        Task {
            if let g = await client.xmltv(ids: ids), !g.isEmpty {
                guide = g
                guideState = ""
            } else {
                guideState = "This provider has no full guide, so programmes load channel by channel."
            }
        }
    }

    func programmes(_ ch: Channel) -> [Programme] {
        if !ch.epgID.isEmpty, let g = guide[ch.epgID], !g.isEmpty { return g }
        return epg.listings[ch.streamID] ?? []
    }

    func nowNext(_ ch: Channel) -> (now: Programme?, next: Programme?) {
        let date = Date()
        let list = programmes(ch).filter { $0.stop > date }
        guard let first = list.first else { return (nil, nil) }
        return first.start <= date ? (first, list.dropFirst().first) : (nil, first)
    }

    // Everything airing now, by genre ("" = all of it)
    func onNow(genre: String = "") -> [NowItem] {
        _ = tick
        var out: [NowItem] = []
        for ch in channels {
            let nn = nowNext(ch)
            guard let now = nn.now else { continue }
            let g = Genre.of(now, channel: ch)
            if !genre.isEmpty && g != genre { continue }
            out.append(NowItem(channel: ch, now: now, next: nn.next, genre: g, game: g == "Sports" ? sports.match(ch, now) : nil))
        }
        return out
    }

    func genreCounts() -> [(String, Int)] {
        let all = onNow()
        return Genre.all.compactMap { g in
            let n = all.filter { $0.genre == g }.count
            return n > 0 ? (g, n) : nil
        }
    }

    // One tile per game, on the channel of yours that carries it
    func scoreboard() -> [ScoreRow] {
        _ = sports.revision
        var best: [String: (Game, Channel, Int)] = [:]
        let now = Date()
        for ch in channels {
            for g in sports.games(for: ch) {
                // What the guide has on this channel at game time; live and finished games are checked against what's
                // on now, since that's what playing the tile shows
                let at = g.when == .live || g.when == .final ? now : g.start.addingTimeInterval(60)
                let p = programmes(ch).first { $0.start <= at && $0.stop > at }
                if !sports.confirms(ch, g, programme: p) { continue }
                // A guide that names the teams beats one that only says "NHL Hockey"
                let named = p.map { Sports.mentions(g, $0) > 0 } ?? false
                let rank = (named ? 10 : 0) + (ch.title.hasSuffix(" 1") ? 2 : 1)
                if let had = best[g.key], had.2 >= rank { continue }
                best[g.key] = (g, ch, rank)
            }
        }
        // A channel shows one live game: with several (a regional network carrying two NHL games), keep the one its
        // guide names; if the guide names none of them, none is certain, so none is shown there
        var liveOn: [String: [String]] = [:]
        for (key, row) in best where row.0.when == .live { liveOn[row.1.id, default: []].append(key) }
        for keys in liveOn.values where keys.count > 1 {
            let named = keys.filter { (best[$0]?.2 ?? 0) >= 10 }
            for k in keys where !(named.count == 1 && named[0] == k) { best[k] = nil }
        }
        return best.values.map { ScoreRow(game: $0.0, channel: $0.1) }.sorted { a, b in
            if a.game.sport != b.game.sport { return a.game.sport < b.game.sport }
            if a.game.leagueRank != b.game.leagueRank { return a.game.leagueRank < b.game.leagueRank }
            if a.game.when != b.game.when { return a.game.when.rawValue < b.game.when.rawValue }
            return a.game.when == .final ? a.game.start > b.game.start : a.game.start < b.game.start
        }
    }

    // Every game (live, later today, finished), each with its confirmed channel from scoreboard() or none
    func scoreLines() -> [ScoreLine] {
        let on = Dictionary(scoreboard().map { ($0.game.key, $0.channel) }, uniquingKeysWith: { a, _ in a })
        return sports.allGames().map { ScoreLine(game: $0, channel: on[$0.key]) }.sorted { a, b in
            if a.game.sport != b.game.sport { return a.game.sport < b.game.sport }
            if a.game.leagueRank != b.game.leagueRank { return a.game.leagueRank < b.game.leagueRank }
            if a.game.when != b.game.when { return a.game.when.rawValue < b.game.when.rawValue }
            if (a.channel == nil) != (b.channel == nil) { return a.channel != nil } // watchable first
            return a.game.when == .final ? a.game.start > b.game.start : a.game.start < b.game.start
        }
    }

    func channels(inGroup g: String) -> [Channel] { channels.filter { $0.group == g } }
    var favoriteChannels: [Channel] { channels.filter { favorites.contains($0.id) } }
    func isFavorite(_ ch: Channel) -> Bool { favorites.contains(ch.id) }

    // ---------- Movies and shows ----------
    // Shelves are made when a playlist opens; each loads the first time its tab is shown
    func shelf(_ kind: VodKind) -> VodShelf { vod[kind] ?? VodShelf(kind: kind) }

    func startShelf(_ kind: VodKind) {
        guard let client, let s = vod[kind] else { return }
        s.startIfNeeded(client: client, primary: doc?.contentFilter.vodPrimary ?? ContentFilter.defaultPrimary)
    }

    func resumePoint(_ item: VodItem) -> Double? {
        guard let p = progress[item.progressKey] ?? progress[item.id], p.t > 30, p.d <= 0 || p.t < p.d - 60 else { return nil }
        return p.t
    }
}

// The full scoreboard: every game today, with the channel of yours that's really showing it, if any
struct ScoreLine: Identifiable {
    let game: Game
    let channel: Channel?
    var id: String { game.key }
}

struct ScoreRow: Identifiable {
    let game: Game
    let channel: Channel
    var id: String { game.key }
}

// Now / next for one channel at a time, for providers without a full guide
@MainActor
final class EPGStore: ObservableObject {
    @Published private(set) var listings: [Int: [Programme]] = [:]
    private var pending = Set<Int>()

    func reset() { listings = [:]; pending = [] }

    func want(_ ch: Channel, client: XtreamClient?) {
        guard let client, listings[ch.streamID] == nil, !pending.contains(ch.streamID) else { return }
        pending.insert(ch.streamID)
        Task {
            let list = await client.shortEPG(streamID: ch.streamID)
            listings[ch.streamID] = list
            pending.remove(ch.streamID)
        }
    }
}

// Movies or shows: the folders matching the profile's "primary" patterns ("VOD | EN*, VOD | IMDB TOP 500"), merged into
// one list, with each folder's name after the pattern as a genre ("VOD | EN Action" → "Action"), like the website.
@MainActor
final class VodShelf: ObservableObject {
    let kind: VodKind
    @Published private(set) var items: [VodItem] = []
    @Published private(set) var tags: [String] = []          // genres, in folder order
    @Published private(set) var loading = true
    @Published private(set) var problem: String?
    private(set) var tagsOf: [String: Set<String>] = [:]     // item id → genres

    init(kind: VodKind) { self.kind = kind }

    private static func norm(_ s: String) -> String {
        re("[\\s|:\\-–_]+").replace(s.uppercased(), with: " ").trimmingCharacters(in: .whitespaces)
    }

    private static func primaryMatch(_ name: String, _ pats: [String]) -> String {
        let n = norm(name)
        for p in pats {
            let star = p.hasSuffix("*")
            var base = p
            while base.hasSuffix("*") { base.removeLast() }
            let pn = norm(base)
            if pn.isEmpty { continue }
            if n == pn || n.hasPrefix(pn + " ") || (star && n.hasPrefix(pn)) { return pn }
        }
        return ""
    }

    private static func pretty(_ s: String) -> String {
        guard s == s.uppercased() else { return s }
        return s.lowercased().capitalized.replacingOccurrences(of: "Imdb", with: "IMDB").replacingOccurrences(of: "Tv", with: "TV")
    }

    private static func isCollection(_ s: String) -> Bool { re("\\b(top|imdb|best|collection|oscar|award|classics?)\\b").test(s) }

    private static func label(_ name: String, _ matched: String) -> String {
        let words = name.split(whereSeparator: { " |:-–_".contains($0) }).map(String.init)
        let skip = matched.isEmpty ? 0 : matched.split(separator: " ").count
        let head = words.prefix(skip).map { $0.uppercased() }.joined(separator: " ")
        let rest = (head == matched ? Array(words.dropFirst(skip)) : words).joined(separator: " ")
        if rest.isEmpty && isCollection(name) { return pretty(words.filter { $0.uppercased() != "VOD" }.joined(separator: " ")) }
        if re("\\bclassics?\\b").test(rest) { return "Classics" }
        return pretty(rest.isEmpty ? "General" : rest)
    }

    private var started = false

    func startIfNeeded(client: XtreamClient, primary: String) {
        guard !started else { return }
        started = true
        Task {
            do {
                let pats = primary.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
                let all = try await client.vodCategories(kind)
                var chosen = all.compactMap { c -> (Category, String)? in
                    let m = Self.primaryMatch(c.name, pats)
                    return m.isEmpty ? nil : (c, Self.label(c.name, m))
                }
                if chosen.isEmpty { chosen = all.prefix(60).map { ($0, Self.label($0.name, "")) } }
                chosen.sort { Self.isCollection($0.1) && !Self.isCollection($1.1) }
                var byKey: [String: Int] = [:]
                for (c, label) in chosen {
                    guard let list = try? await client.vodItems(kind, category: c.id) else { continue }
                    var batch = items
                    for it in list {
                        let t = Titles.parse(it.name)
                        let key = t.title.lowercased().filter { $0.isLetter || $0.isNumber } + "|\(it.year == 0 ? t.year : it.year)"
                        if let i = byKey[key] {
                            tagsOf[batch[i].id, default: []].insert(label)
                        } else {
                            byKey[key] = batch.count
                            batch.append(it)
                            tagsOf[it.id, default: []].insert(label)
                        }
                    }
                    if !tags.contains(label) { tags.append(label) }
                    items = batch
                    loading = false
                }
                loading = false
                if items.isEmpty { problem = "No \(kind == .movie ? "movies" : "shows") found with this profile’s filter." }
            } catch {
                loading = false
                problem = error.localizedDescription
            }
        }
    }

    func items(tag: String, sort: VodSort) -> [VodItem] {
        let list = tag.isEmpty ? items : items.filter { tagsOf[$0.id]?.contains(tag) == true }
        switch sort {
        case .added: return list.sorted { $0.added > $1.added }
        case .rating: return list.sorted { $0.rating > $1.rating }
        case .year: return list.sorted { $0.year > $1.year }
        case .title: return list.sorted { $0.title.localizedCaseInsensitiveCompare($1.title) == .orderedAscending }
        }
    }
}

enum VodSort: String, CaseIterable, Identifiable {
    case added = "Recently added", rating = "Top rated", year = "Newest", title = "A–Z"
    var id: String { rawValue }
}
