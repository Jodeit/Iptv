import Foundation

// An Xtream Codes panel, read through player_api.php the way js/xtream.js does.
struct XtreamAccount: Hashable {
    let server: String
    let username: String
    let password: String

    // http://host:port/get.php?username=…&password=…&type=m3u_plus (or player_api.php)
    init?(playlistURL: String) {
        guard let c = URLComponents(string: playlistURL), let scheme = c.scheme, let host = c.host else { return nil }
        let path = c.path
        guard path.lowercased().hasSuffix("/get.php") || path.lowercased().hasSuffix("/player_api.php") else { return nil }
        let q = c.queryItems ?? []
        guard let user = q.first(where: { $0.name == "username" })?.value,
              let pass = q.first(where: { $0.name == "password" })?.value else { return nil }
        let base = String(path[..<path.range(of: "/", options: .backwards)!.lowerBound])
        server = "\(scheme)://\(host)\(c.port.map { ":\($0)" } ?? "")\(base)"
        username = user
        password = pass
    }
}

struct Category: Identifiable, Hashable {
    let id: String
    let name: String
    static let favoritesID = "__favorites__"
    var isFavorites: Bool { id == Category.favoritesID }
}

struct Channel: Identifiable, Hashable, Codable {
    let id: String // the stream URL, as the web app uses it (favourites are keyed by it)
    let streamID: Int
    let num: Int
    let name: String
    let logo: URL?
    let group: String
    var epgID: String
    // What to try, in order: the panel's raw MPEG-TS address (what the web app plays), then the usual /live/ forms,
    // then the same for duplicate copies of this station.
    var sources: [URL]
    // From Normalize.annotate: the name without decoration, and the network and city of a local station
    var clean = ""
    var net = ""
    var market = ""

    var title: String { clean.isEmpty ? name : clean }
}

struct Programme: Hashable {
    let title: String
    let description: String
    var category = ""
    let start: Date
    let stop: Date

    init(title: String, description: String, category: String = "", start: Date, stop: Date) {
        self.title = title
        self.description = description
        self.category = category
        self.start = start
        self.stop = stop
    }

    var progress: Double {
        let total = stop.timeIntervalSince(start)
        return total > 0 ? min(1, max(0, Date().timeIntervalSince(start) / total)) : 0
    }
}

enum VodKind: String { case movie, series, episode }

// A film, a show, or one episode of a show
struct VodItem: Identifiable, Hashable {
    let id: String
    let kind: VodKind
    let name: String
    let poster: URL?
    var rating: Double = 0
    var year = 0
    var added = 0
    var plot = ""
    var genre = ""
    var cast = ""
    var streamID = 0     // films
    var seriesID = 0     // shows and episodes
    var url: URL?        // films and episodes
    var seriesName = ""  // episodes
    var season = 0
    var episode = 0
    var runtime = ""

    var title: String { Titles.parse(name).title.isEmpty ? name : Titles.parse(name).title }
    var progressKey: String { Titles.progressKey(kind: kind, name: name, seriesName: seriesName, season: season, episode: episode) }
}

enum XtreamError: LocalizedError {
    case refused, noAPI, http(Int)
    var errorDescription: String? {
        switch self {
        case .refused: return "The provider refused the login. Check the username and password on your phone."
        case .noAPI: return "This provider doesn’t offer the Xtream API, which the Apple TV app needs for now."
        case .http(let s): return "The provider answered HTTP \(s)."
        }
    }
}

final class XtreamClient {
    let account: XtreamAccount
    private(set) var streamBase: String
    private var liveCats: [Category] = []
    private var allLive: [Channel]?
    private let session: URLSession

    init(account: XtreamAccount) {
        self.account = account
        streamBase = account.server
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 30
        cfg.httpMaximumConnectionsPerHost = 4
        // Some panels refuse requests without a familiar user agent
        cfg.httpAdditionalHeaders = ["User-Agent": "VLC/3.0.20 LibVLC/3.0.20"]
        session = URLSession(configuration: cfg)
    }

    private func url(_ action: String?, _ params: [String: String] = [:]) -> URL {
        var c = URLComponents(string: "\(account.server)/player_api.php")!
        var q = [URLQueryItem(name: "username", value: account.username), URLQueryItem(name: "password", value: account.password)]
        if let action { q.append(URLQueryItem(name: "action", value: action)) }
        q += params.map { URLQueryItem(name: $0.key, value: $0.value) }
        c.queryItems = q
        return c.url!
    }

    private func json(_ u: URL) async throws -> Any {
        let (data, res) = try await session.data(from: u)
        let status = (res as? HTTPURLResponse)?.statusCode ?? 200
        guard (200..<300).contains(status) else { throw XtreamError.http(status) }
        return try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
    }

    // Account check, and where streams are served from (the panel can advertise another host or port).
    func login() async throws {
        guard let info = try await json(url(nil)) as? [String: Any], let user = info["user_info"] as? [String: Any] else {
            throw XtreamError.noAPI
        }
        if jsonInt(user["auth"]) == 0 { throw XtreamError.refused }
        if let si = info["server_info"] as? [String: Any], let host = si["url"] as? String, !host.isEmpty {
            let proto = (si["server_protocol"] as? String) == "https" ? "https" : "http"
            let port = jsonString(proto == "https" ? si["https_port"] : si["port"])
            streamBase = "\(proto)://\(host)\(port.isEmpty || port == "80" || port == "443" ? "" : ":\(port)")"
        }
    }

    func liveCategories() async throws -> [Category] {
        let rows = try await json(url("get_live_categories")) as? [[String: Any]] ?? []
        liveCats = rows.map { Category(id: jsonString($0["category_id"]), name: ($0["category_name"] as? String) ?? "Uncategorized") }
        return liveCats
    }

    func liveChannels(category: String?) async throws -> [Channel] {
        if category == nil, let allLive { return allLive }
        let rows = try await json(url("get_live_streams", category.map { ["category_id": $0] } ?? [:])) as? [[String: Any]] ?? []
        let names = Dictionary(liveCats.map { ($0.id, $0.name) }, uniquingKeysWith: { a, _ in a })
        let auth = "\(account.username.uriComponent)/\(account.password.uriComponent)"
        let list: [Channel] = rows.enumerated().compactMap { i, s in
            guard let sid = jsonInt(s["stream_id"]) else { return nil }
            let plain = "\(streamBase)/\(auth)/\(sid)"
            let sources = [plain, "\(streamBase)/live/\(auth)/\(sid).ts", "\(streamBase)/live/\(auth)/\(sid).m3u8"].compactMap(URL.init(string:))
            let logo = (s["stream_icon"] as? String).flatMap { $0.isEmpty ? nil : URL(string: $0) }
            let name = (s["name"] as? String) ?? "Channel \(sid)", group = names[jsonString(s["category_id"])] ?? ""
            let a = Normalize.annotate(name: name, group: group)
            return Channel(id: plain, streamID: sid, num: jsonInt(s["num"]) ?? i + 1, name: name, logo: logo, group: group,
                           epgID: (s["epg_channel_id"] as? String) ?? "", sources: sources, clean: a.clean, net: a.net, market: a.market)
        }
        if category == nil { allLive = list }
        return list
    }

    // The panel's whole guide in one XMLTV file (most panels have it): programmes from 3 hours ago to `hours` ahead
    // for the given guide ids. nil if the panel has none.
    func xmltv(ids: Set<String>, hours: Double = 12) async -> [String: [Programme]]? {
        var c = URLComponents(string: "\(account.server)/xmltv.php")!
        c.queryItems = [URLQueryItem(name: "username", value: account.username), URLQueryItem(name: "password", value: account.password)]
        guard let u = c.url, let (file, res) = try? await session.download(from: u),
              ((res as? HTTPURLResponse)?.statusCode ?? 200) < 300 else { return nil }
        defer { try? FileManager.default.removeItem(at: file) }
        return await Task.detached(priority: .utility) {
            XMLTVParser.parse(file: file, ids: ids, from: Date().addingTimeInterval(-3 * 3600), to: Date().addingTimeInterval(hours * 3600))
        }.value
    }

    // ---- Movies and shows ----
    func vodCategories(_ kind: VodKind) async throws -> [Category] {
        let rows = try await json(url(kind == .movie ? "get_vod_categories" : "get_series_categories")) as? [[String: Any]] ?? []
        return rows.map { Category(id: jsonString($0["category_id"]), name: ($0["category_name"] as? String) ?? "Uncategorized") }
    }

    func vodItems(_ kind: VodKind, category: String) async throws -> [VodItem] {
        let rows = try await json(url(kind == .movie ? "get_vod_streams" : "get_series", ["category_id": category])) as? [[String: Any]] ?? []
        let auth = "\(account.username.uriComponent)/\(account.password.uriComponent)"
        return rows.compactMap { r in
            let name = (r["name"] as? String) ?? ""
            if kind == .movie {
                guard let sid = jsonInt(r["stream_id"]) else { return nil }
                let ext = (r["container_extension"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "mp4"
                let u = "\(streamBase)/movie/\(auth)/\(sid).\(ext)"
                return VodItem(id: u, kind: .movie, name: name, poster: imageURL(r["stream_icon"]), rating: jsonDouble(r["rating"]) ?? 0,
                               year: jsonInt(r["year"]) ?? Titles.parse(name).year, added: jsonInt(r["added"]) ?? 0, streamID: sid, url: URL(string: u))
            }
            guard let sid = jsonInt(r["series_id"]) else { return nil }
            return VodItem(id: "xtream-series:\(sid)", kind: .series, name: name, poster: imageURL(r["cover"]), rating: jsonDouble(r["rating"]) ?? 0,
                           year: Titles.parse(name).year, added: jsonInt(r["last_modified"]) ?? 0, plot: (r["plot"] as? String) ?? "",
                           genre: (r["genre"] as? String) ?? "", cast: (r["cast"] as? String) ?? "", seriesID: sid)
        }
    }

    // A film's plot, cast and runtime
    func movieInfo(_ item: VodItem) async -> VodItem {
        guard let r = try? await json(url("get_vod_info", ["vod_id": String(item.streamID)])) as? [String: Any],
              let i = r["info"] as? [String: Any] else { return item }
        var out = item
        out.plot = (i["plot"] as? String) ?? (i["description"] as? String) ?? item.plot
        out.cast = (i["cast"] as? String) ?? (i["actors"] as? String) ?? item.cast
        out.genre = (i["genre"] as? String) ?? item.genre
        out.runtime = runtime(i["duration"]) ?? runtime(i["duration_secs"]) ?? ""
        return out
    }

    // A show's episodes, season by season, plus its plot
    func episodes(_ show: VodItem, tmdbKey: String = "") async throws -> (show: VodItem, episodes: [VodItem]) {
        guard let info = try await json(url("get_series_info", ["series_id": String(show.seriesID)])) as? [String: Any] else { return (show, []) }
        var s = show
        if let si = info["info"] as? [String: Any] {
            s.plot = (si["plot"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? s.plot
            s.cast = (si["cast"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? s.cast
            s.genre = (si["genre"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? s.genre
        }
        let auth = "\(account.username.uriComponent)/\(account.password.uriComponent)"
        var out: [VodItem] = []
        let seasons = info["episodes"] as? [String: Any] ?? [:]
        // The show's TMDB id, for episode names when the provider only has "S07E01"
        let si = info["info"] as? [String: Any] ?? [:]
        let tmdbShow = String(describing: si["tmdb"] ?? si["tmdb_id"] ?? "").filter(\.isNumber)
        for key in seasons.keys.sorted(by: { (Int($0) ?? 0) < (Int($1) ?? 0) }) {
            let rows = seasons[key] as? [[String: Any]] ?? []
            var names: [Int: String] = [:]
            if !tmdbKey.isEmpty, !tmdbShow.isEmpty, let sn = Int(key) ?? rows.first.flatMap({ jsonInt($0["season"]) }),
               rows.contains(where: { e in
                   let ei = e["info"] as? [String: Any] ?? [:]
                   let raw = (e["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? (ei["name"] as? String) ?? ""
                   return Titles.episode(raw, show: show.name, number: 0) == "Episode 0"
               }) {
                names = await TMDB.episodeNames(key: tmdbKey, show: tmdbShow, season: sn)
            }
            for e in rows {
                let id = jsonString(e["id"])
                let ext = (e["container_extension"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "mp4"
                let u = "\(streamBase)/series/\(auth)/\(id).\(ext)"
                let ei = e["info"] as? [String: Any] ?? [:]
                let n = jsonInt(e["episode_num"]) ?? 0, season = Int(key) ?? jsonInt(e["season"]) ?? 0
                var name = Titles.episode((e["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? (ei["name"] as? String) ?? "",
                                          show: show.name, number: n)
                if name == "Episode \(n)", let better = names[n] { name = better }
                out.append(VodItem(id: u, kind: .episode, name: name,
                                   poster: imageURL(ei["movie_image"]) ?? show.poster, plot: (ei["plot"] as? String) ?? "",
                                   seriesID: show.seriesID, url: URL(string: u), seriesName: show.name, season: season, episode: n,
                                   runtime: runtime(ei["duration"]) ?? runtime(ei["duration_secs"]) ?? ""))
            }
        }
        return (s, out)
    }

    private func imageURL(_ v: Any?) -> URL? {
        guard let s = v as? String, !s.isEmpty else { return nil }
        return URL(string: s)
    }

    // "02:22:00" or 8520 seconds → "2h 22m"
    private func runtime(_ v: Any?) -> String? {
        var secs = 0
        if let s = v as? String, s.contains(":") {
            let p = s.split(separator: ":").compactMap { Int($0) }
            secs = p.reduce(0) { $0 * 60 + $1 }
        } else if let n = jsonInt(v) { secs = n }
        guard secs > 60 else { return nil }
        return secs >= 3600 ? "\(secs / 3600)h \(secs % 3600 / 60)m" : "\(secs / 60) min"
    }

    // Now and the next few programmes for one channel (titles come base64-encoded).
    func shortEPG(streamID: Int) async -> [Programme] {
        guard let obj = try? await json(url("get_short_epg", ["stream_id": String(streamID), "limit": "6"])) as? [String: Any],
              let rows = obj["epg_listings"] as? [[String: Any]] else { return [] }
        let b64 = { (v: Any?) -> String in
            let s = (v as? String) ?? ""
            return Data(base64Encoded: s).flatMap { String(data: $0, encoding: .utf8) } ?? s
        }
        return rows.compactMap { r in
            guard let a = jsonDouble(r["start_timestamp"]), let b = jsonDouble(r["stop_timestamp"]) else { return nil }
            return Programme(title: b64(r["title"]), description: b64(r["description"]),
                             start: Date(timeIntervalSince1970: a), stop: Date(timeIntervalSince1970: b))
        }.sorted { $0.start < $1.start }
    }
}
