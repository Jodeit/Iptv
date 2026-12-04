import Foundation

// Live scores from ESPN's public scoreboard, matched to your channels by network (js/sports.js):
// "College Football" on ESPN becomes "Alabama at Georgia · 3rd 4:12 · 14–10".
struct Team: Hashable {
    let name: String
    let score: String
    let logo: URL?
    let rank: Int
    let won: Bool
}

struct Game: Identifiable, Hashable {
    enum When: Int { case live = 0, later = 1, final = 2, tomorrow = 3 }
    let key: String
    let title: String
    let sport: String
    let start: Date
    let state: String // pre | in | post
    let detail: String
    let away: Team?
    let home: Team?
    let leaders: [(String, String, String)] // golf: position, name, score
    let nets: Set<String>
    var when: When = .later
    var league = ""          // "NBA", "Men's College Basketball": the scoreboard's sections
    var leagueRank = 99
    var id: String { key }

    var period: String {
        if !leaders.isEmpty { return detail }
        switch when {
        case .live: return detail
        case .final: return detail.isEmpty ? "Final" : detail
        default: return "Starts \(start.formatted(date: Calendar.current.isDateInToday(start) ? .omitted : .abbreviated, time: .shortened))"
        }
    }

    static func == (a: Game, b: Game) -> Bool { a.key == b.key && a.detail == b.detail && a.away == b.away && a.home == b.home }
    func hash(into h: inout Hasher) { h.combine(key) }
}

@MainActor
final class Sports: ObservableObject {
    @Published private(set) var revision = 0
    private var boards: [String: (at: Date, ok: Bool, games: [Game])] = [:]
    private var pending = Set<String>()
    private var index: [String: [Game]]?

    static let leagues: [(NSRegularExpression, String)] = [
        (re("women'?s college basketball|wncaa"), "basketball/womens-college-basketball"),
        (re("lpga|women'?s golf"), "golf/lpga"),
        (re("college basketball|ncaa.*basketball|ncaab|march madness"), "basketball/mens-college-basketball"),
        (re("college football|ncaa football|ncaaf"), "football/college-football"),
        (re("\\bnfl\\b|monday night football|sunday night football|thursday night football|pro football"), "football/nfl"),
        (re("\\bwnba\\b"), "basketball/wnba"),
        (re("\\bnba\\b|pro basketball"), "basketball/nba"),
        (re("\\bmlb\\b|major league baseball|baseball"), "baseball/mlb"),
        (re("\\bnhl\\b|hockey"), "hockey/nhl"),
        (re("premier league"), "soccer/eng.1"),
        (re("\\bmls\\b|major league soccer"), "soccer/usa.1"),
        (re("la ?liga"), "soccer/esp.1"),
        (re("bundesliga"), "soccer/ger.1"),
        (re("serie a\\b"), "soccer/ita.1"),
        (re("champions league"), "soccer/uefa.champions"),
        (re("europa league"), "soccer/uefa.europa"),
        (re("nations league"), "soccer/uefa.nations"),
        (re("\\bgolf\\b|\\bpga\\b|masters|u\\.s\\. open|the open championship"), "golf/pga"),
    ]
    // Scoreboard sections: each sport split by league, in this order (js/sports.js LEAGUE_NAMES)
    static let leagueNames: [(String, String)] = [
        ("football/nfl", "NFL"), ("football/college-football", "College Football"),
        ("basketball/nba", "NBA"), ("basketball/mens-college-basketball", "Men's College Basketball"), ("basketball/wnba", "WNBA"),
        ("basketball/womens-college-basketball", "Women's College Basketball"),
        ("baseball/mlb", "MLB"), ("hockey/nhl", "NHL"),
        ("soccer/eng.1", "Premier League"), ("soccer/uefa.champions", "Champions League"), ("soccer/uefa.europa", "Europa League"),
        ("soccer/usa.1", "MLS"), ("soccer/esp.1", "La Liga"), ("soccer/ger.1", "Bundesliga"), ("soccer/ita.1", "Serie A"),
        ("soccer/uefa.nations", "Nations League"),
        ("golf/pga", "PGA Tour"), ("golf/lpga", "LPGA Tour"),
    ]
    private static let sportNames = ["baseball": "Baseball", "basketball": "Basketball", "football": "Football", "golf": "Golf",
                                     "hockey": "Hockey", "soccer": "Soccer"]
    private static let alias = ["espn1": "espn", "foxsports1": "fs1", "foxsports2": "fs2", "bigtennetwork": "btn", "accnetwork": "accn",
                                "cbssportsnetwork": "cbssn", "espnnews": "espnews", "secnetworkplus": "secnetwork", "golfchnl": "golfchannel"]

    static func sportOf(_ league: String) -> String {
        let key = String(league.split(whereSeparator: { $0 == "/" || $0 == "#" }).first ?? "").lowercased()
        return sportNames[key] ?? (key.isEmpty ? "Other" : key.prefix(1).uppercased() + key.dropFirst())
    }

    static func leagueOf(_ p: Programme) -> String {
        let text = "\(p.title) \(p.category) \(p.description)"
        return leagues.first { $0.0.test(text) }?.1 ?? ""
    }

    // Channel and network names brought to one spelling ("Fox Sports 1 HD" → "fs1")
    static func net(_ s: String) -> String {
        var k = s.lowercased().replacingOccurrences(of: "+", with: "plus")
        k = re("\\b(hd|us|usa|fhd|4k)\\b").replace(k, with: "")
        k = re("[^a-z0-9]").replace(k, with: "")
        return alias[k] ?? k
    }

    static func key(of ch: Channel) -> String {
        var k = net(ch.net.isEmpty ? ch.title : ch.net)
        if re("\\bPLUS\\b|\\+").test(ch.group) && !k.hasSuffix("plus") { k += "plus" }
        return k
    }

    func wantAll() { for l in Set(Self.leagues.map { $0.1 }) { want(l) } }

    func want(_ league: String) {
        guard !league.isEmpty, !pending.contains(league) else { return }
        if let b = boards[league], Date().timeIntervalSince(b.at) < (b.ok ? 60 : 300) { return }
        pending.insert(league)
        Task {
            var games: [Game] = []
            var ok = false
            if let u = URL(string: "https://site.api.espn.com/apis/site/v2/sports/\(league)/scoreboard"),
               let (data, _) = try? await URLSession.shared.data(from: u),
               let d = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                ok = true
                let rank = Self.leagueNames.firstIndex { $0.0 == league } ?? 99
                let name = rank < 99 ? Self.leagueNames[rank].1 : Self.sportOf(league)
                games = (d["events"] as? [[String: Any]] ?? []).compactMap { ev in
                    guard var g = Self.normalize(ev, league: league) else { return nil }
                    g.league = name
                    g.leagueRank = rank
                    return g
                }
            }
            boards[league] = (Date(), ok, games)
            pending.remove(league)
            index = nil
            revision += 1
        }
    }

    private static func normalize(_ ev: [String: Any], league: String) -> Game? {
        guard let c = (ev["competitions"] as? [[String: Any]])?.first else { return nil }
        var nets = Set<String>()
        for b in c["broadcasts"] as? [[String: Any]] ?? [] { for n in b["names"] as? [String] ?? [] { nets.insert(net(n)) } }
        for g in c["geoBroadcasts"] as? [[String: Any]] ?? [] {
            if let s = (g["media"] as? [String: Any])?["shortName"] as? String { nets.insert(net(s)) }
        }
        let st = (ev["status"] as? [String: Any])?["type"] as? [String: Any] ?? [:]
        let state = (st["state"] as? String) ?? "pre"
        let shortDetail = (st["shortDetail"] as? String) ?? ""
        let start = ISO8601DateFormatter.loose((ev["date"] as? String) ?? "") ?? Date.distantPast
        let comps = c["competitors"] as? [[String: Any]] ?? []
        let name = (ev["name"] as? String) ?? (ev["shortName"] as? String) ?? ""
        if sportOf(league) == "Golf" {
            let players = comps.filter { $0["athlete"] != nil }
            guard !players.isEmpty else { return nil }
            let leaders = players.prefix(5).enumerated().map { i, p -> (String, String, String) in
                let a = p["athlete"] as? [String: Any] ?? [:]
                return (String(jsonInt(p["order"]) ?? i + 1), (a["shortName"] as? String) ?? (a["displayName"] as? String) ?? "",
                        jsonString(p["score"]).isEmpty ? "E" : jsonString(p["score"]))
            }
            let detail = state == "post" ? "Final" : shortDetail.isEmpty ? (state == "in" ? "In progress" : "Upcoming") : shortDetail
            return Game(key: "\(name)|\(start.timeIntervalSince1970)", title: name.isEmpty ? "Golf leaderboard" : name, sport: "Golf", start: start,
                        state: state, detail: detail, away: nil, home: nil, leaders: leaders, nets: nets)
        }
        guard let away = comps.first(where: { ($0["homeAway"] as? String) == "away" }),
              let home = comps.first(where: { ($0["homeAway"] as? String) == "home" }) else { return nil }
        func team(_ t: [String: Any]) -> Team {
            let tm = t["team"] as? [String: Any] ?? [:]
            let logo = (tm["logo"] as? String) ?? ((tm["logos"] as? [[String: Any]])?.first?["href"] as? String) ?? ""
            let rank = jsonInt((t["curatedRank"] as? [String: Any])?["current"]) ?? 0
            return Team(name: (tm["shortDisplayName"] as? String) ?? (tm["displayName"] as? String) ?? (tm["name"] as? String) ?? "",
                        score: jsonString(t["score"]), logo: URL(string: logo), rank: rank > 0 && rank <= 25 ? rank : 0,
                        won: (t["winner"] as? Bool) ?? false)
        }
        let a = team(away), h = team(home)
        var period = shortDetail
        if re("half").test(shortDetail) { period = "Halftime" }
        else if let g = re("^(\\S+)\\s+-\\s+(.+)$", false).groups(shortDetail), re("[:'’]|^\\d", false).test(g[1]) { period = "\(g[2]) \(g[1])" }
        let detail = state == "in" ? period : state == "post" ? (re("^Final/?").replace(shortDetail, with: "Final ").trimmingCharacters(in: .whitespaces)) : ""
        return Game(key: "\(a.name) at \(h.name)|\(start.timeIntervalSince1970)", title: "\(a.name) at \(h.name)", sport: sportOf(league), start: start,
                    state: state, detail: detail.isEmpty && state == "post" ? "Final" : detail, away: a, home: h, leaders: [], nets: nets)
    }

    // network → games: live, later today (until 3 am), final
    private func games() -> [String: [Game]] {
        if let index { return index }
        var idx: [String: [Game]] = [:]
        var cut = Calendar.current.startOfDay(for: Date()).addingTimeInterval(27 * 3600)
        if cut < Date() { cut = cut.addingTimeInterval(86400) }
        var seen = Set<String>()
        for (league, b) in boards {
            for var g in b.games where !seen.contains(g.key) {
                seen.insert(g.key)
                g.when = g.state == "in" ? .live : g.state == "post" ? .final : g.start < cut ? .later : .tomorrow
                if g.when == .tomorrow { continue }
                _ = league
                for n in g.nets { idx[n, default: []].append(g) }
            }
        }
        index = idx
        return idx
    }

    // Every game on today's boards, once each
    func allGames() -> [Game] {
        var seen = Set<String>()
        return games().values.flatMap { $0 }.filter { seen.insert($0.key).inserted }
    }

    func games(for ch: Channel) -> [Game] { games()[Self.key(of: ch)] ?? [] }

    // How many of the game's teams the programme names ("Notre Dame at Vanderbilt" → 2)
    static func mentions(_ g: Game, _ p: Programme) -> Int {
        let text = " \(p.title) \(p.description) ".lowercased()
        if g.away == nil && g.home == nil {
            // Golf: the event's own words ("Hero World Challenge" → "hero"), not the generic ones every event shares
            let generic: Set<String> = ["world", "challenge", "championship", "tour", "open", "golf", "classic", "invitational",
                                        "group", "presented", "the", "and", "cup", "series", "final"]
            let words = g.title.lowercased().split(whereSeparator: { !$0.isLetter }).map(String.init)
                .filter { $0.count >= 4 && !generic.contains($0) }
            return words.filter { text.contains($0) }.count
        }
        return [g.away?.name, g.home?.name].compactMap { $0?.lowercased() }.filter { $0.count >= 3 && text.contains($0) }.count
    }

    // Catch-all channels for streaming services ("USA ESPN PLUS", "USA PRIME VIDEO") carry no guide and show a
    // placeholder card, so a game listed on that service can't be put on them unless the channel name names it
    static func isServiceChannel(_ ch: Channel) -> Bool {
        re("\\b(plus|prime|peacock|paramount|disney|max|netflix|apple|dazn|fubo|hulu|sling|youtube)\\b|\\+|✦").test("\(ch.title) \(ch.name) \(ch.group)".lowercased())
    }

    // "College Football" → the game this channel is showing, if there's a confident match. A network can carry several
    // games at once (regional NFL on CBS and FOX, college games on ABC and ESPN+), so the teams the guide names decide;
    // with several candidates and none named, there's no confident match.
    func match(_ ch: Channel, _ p: Programme) -> Game? {
        let league = Self.leagueOf(p)
        guard !league.isEmpty, let b = boards[league], b.ok else { return nil }
        let me = Self.key(of: ch)
        let here = b.games.filter { $0.nets.contains(me) && $0.state != "post" && $0.start < p.stop.addingTimeInterval(1800)
            && $0.start > p.start.addingTimeInterval(-4 * 3600) }
        if let named = here.max(by: { Self.mentions($0, p) < Self.mentions($1, p) }), Self.mentions(named, p) > 0 { return named }
        let live = here.filter { $0.state == "in" }
        if live.count == 1 { return live[0] }
        if live.count > 1 { return nil }
        let soon = here.sorted { abs($0.start.timeIntervalSince(p.start)) < abs($1.start.timeIntervalSince(p.start)) }
        guard let best = soon.first else { return nil }
        if soon.count > 1, abs(soon[1].start.timeIntervalSince(best.start)) < 1800 { return nil } // two at the same time
        return best
    }

    // Whether this channel's guide agrees it's showing the game: the guide names the teams, or shows that league's
    // match, or has nothing at that time. A channel showing a different game or a non-sport programme doesn't count.
    func confirms(_ ch: Channel, _ g: Game, programme p: Programme?) -> Bool {
        guard let p else {
            // No guide entry: an event channel that names the game, or an ordinary network for a game that's on now or
            // later. A finished game, or a streaming catch-all channel, can't be checked, so it isn't shown.
            let named = Self.mentions(g, Programme(title: ch.name, description: "", start: .distantPast, stop: .distantFuture)) > 0
            return named || (g.state != "post" && !Self.isServiceChannel(ch))
        }
        if Self.mentions(g, p) > 0 { return true }
        // A finished game only while the channel still shows it (the guide names it): otherwise playing the tile
        // lands on whatever came after. Golf needs the event named too; any golf on the channel isn't enough.
        if g.state == "post" || g.sport == "Golf" { return false }
        if g.state != "post", let m = match(ch, p) { return m.key == g.key }
        // No single match (finished, or several at once and none named): fine if it's that sport, not if it's the news
        return Self.sportOf(Self.leagueOf(p)) == g.sport
    }
}

extension ISO8601DateFormatter {
    // ESPN writes "2024-12-03T01:00Z" (no seconds)
    static func loose(_ s: String) -> Date? {
        let f = ISO8601DateFormatter()
        if let d = f.date(from: s) { return d }
        return f.date(from: s.replacingOccurrences(of: "Z", with: ":00Z"))
    }
}
