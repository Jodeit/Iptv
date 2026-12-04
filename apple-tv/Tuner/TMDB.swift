import Foundation

// Episode names from TMDB (themoviedb.org), for providers whose episode titles are only "S07E01". Uses the profile's
// own TMDB key (the website's Settings → TMDB key, synced with the profile); without one, episodes keep "Episode N".
enum TMDB {
    private static var cache: [String: [Int: String]] = [:]

    // Episode number → name for one season of a show, by the show's TMDB id
    static func episodeNames(key: String, show: String, season: Int) async -> [Int: String] {
        let cacheKey = "\(show)/\(season)"
        if let hit = await MainActor.run(body: { cache[cacheKey] }) { return hit }
        guard !key.isEmpty, !show.isEmpty,
              var c = URLComponents(string: "https://api.themoviedb.org/3/tv/\(show)/season/\(season)") else { return [:] }
        // A v3 key is 32 hex characters and goes in the query; anything longer is a v4 read token for the header
        let v3 = key.count == 32
        if v3 { c.queryItems = [URLQueryItem(name: "api_key", value: key)] }
        guard let url = c.url else { return [:] }
        var req = URLRequest(url: url, timeoutInterval: 10)
        if !v3 { req.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
        guard let (data, res) = try? await URLSession.shared.data(for: req),
              (res as? HTTPURLResponse)?.statusCode == 200,
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        var out: [Int: String] = [:]
        for e in obj["episodes"] as? [[String: Any]] ?? [] {
            guard let n = jsonInt(e["episode_number"]), let name = e["name"] as? String else { continue }
            let t = name.trimmingCharacters(in: .whitespaces)
            // TMDB's own placeholder ("Episode 3") is no better than ours
            if !t.isEmpty, t.range(of: "^Episode \\d+$", options: .regularExpression) == nil { out[n] = t }
        }
        await MainActor.run { cache[cacheKey] = out }
        return out
    }
}
