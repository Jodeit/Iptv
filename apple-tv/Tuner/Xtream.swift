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

struct Channel: Identifiable, Hashable {
    let id: String // the stream URL, as the web app uses it (favourites are keyed by it)
    let streamID: Int
    let num: Int
    let name: String
    let logo: URL?
    let group: String
    let epgID: String
    // What to try, in order: the panel's raw MPEG-TS address (what the web app plays), then the usual /live/ forms.
    let sources: [URL]
}

struct Programme: Hashable {
    let title: String
    let description: String
    let start: Date
    let stop: Date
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
            return Channel(id: plain, streamID: sid, num: jsonInt(s["num"]) ?? i + 1, name: (s["name"] as? String) ?? "Channel \(sid)",
                           logo: logo, group: names[jsonString(s["category_id"])] ?? "", epgID: (s["epg_channel_id"] as? String) ?? "",
                           sources: sources)
        }
        if category == nil { allLive = list }
        return list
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
