import Foundation

// The synced profile document (see js/profiles.js): playlists, favourites, content filter, resume points.
// Kept as the raw JSON object so fields this app doesn't know about survive when it writes back later.
struct Playlist: Identifiable, Hashable {
    let key: String
    let name: String
    let url: String
    var id: String { key }
}

struct ProfileDoc {
    var raw: [String: Any]

    init(data: Data) throws {
        raw = (try JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
    }

    var playlists: [Playlist] {
        let removed = raw["playlistsRemoved"] as? [String: Any] ?? [:]
        return (raw["playlists"] as? [[String: Any]] ?? []).compactMap { p in
            guard let url = p["url"] as? String, !url.isEmpty else { return nil }
            let key = p["key"] as? String ?? url
            if let gone = jsonDouble(removed[key]), gone >= (jsonDouble(p["at"]) ?? 0) { return nil }
            return Playlist(key: key, name: (p["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "Playlist", url: url)
        }
    }

    // The playlist last opened on any device
    var lastURL: String? { (raw["last"] as? [String: Any])?["url"] as? String }

    // Favourite ids (for Xtream live channels: the stream URL) that weren't removed afterwards
    var favorites: Set<String> {
        let favs = raw["favs"] as? [String: Any] ?? [:]
        let removed = raw["favsRemoved"] as? [String: Any] ?? [:]
        return Set(favs.compactMap { id, t in (jsonDouble(removed[id]) ?? 0) > (jsonDouble(t) ?? 0) ? nil : id })
    }

    var contentFilter: ContentFilter { ContentFilter(raw["contentFilter"] as? [String: Any]) }
}

// Region filter for live channels (js/filter.js): "US, USA, United States" keeps groups with the token US or USA,
// or the phrase UNITED STATES. Off unless the profile turned it on.
struct ContentFilter {
    let on: Bool
    let live: String

    init(_ cfg: [String: Any]?) {
        on = cfg?["on"] as? Bool ?? false
        live = cfg?["live"] as? String ?? "US, USA, United States"
    }

    func keepsLive(_ group: String) -> Bool {
        guard on else { return true }
        let words = live.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces).uppercased() }.filter { !$0.isEmpty }
        if words.isEmpty { return true }
        let upper = group.uppercased()
        let tokens = Set(upper.split(whereSeparator: { !($0.isASCII && ($0.isLetter || $0.isNumber)) }).map(String.init))
        return words.contains { w in
            w.contains(where: { !($0.isASCII && ($0.isLetter || $0.isNumber)) }) ? upper.contains(w) : tokens.contains(w)
        }
    }
}
