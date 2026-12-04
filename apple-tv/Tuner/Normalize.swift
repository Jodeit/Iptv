import Foundation

// Channel tidying, ported from js/normalize.js so the Apple TV shows the same list as the website:
// clean names, the broadcast network and city of local stations, the home market's stations only, and one entry per
// station (the other copies are kept as fallback streams).
enum Normalize {
    static let networks: Set<String> = ["ABC", "CBS", "NBC", "FOX", "PBS", "CW", "ION", "MYNETWORKTV", "MYNETWORK", "MNTV", "TELEMUNDO",
                                        "UNIVISION", "UNIMAS", "ESTRELLA", "AZTECA", "METV", "ANTENNA", "COZI", "GRIT", "LAFF", "BOUNCE",
                                        "ESCAPE", "GETTV", "COMET", "CHARGE", "HEROES"]
    static let national: Set<String> = ["NEWS", "SPORTS", "SPORT", "BUSINESS", "NOW", "WEATHER", "KIDS", "FAMILY", "MOVIES", "MOVIE",
                                        "DRAMA", "SOAP", "SOAPS", "COMEDY", "ENTERTAINMENT", "LIFE", "DEPORTES", "UNIVERSO", "NATION",
                                        "CLASSICS", "CLASSIC", "PLUS", "GOLF", "NETWORK", "RADIO", "MUSIC", "DOCS", "CRIME", "LAW", "REALITY"]
    static let marketAliases: [String: [String]] = ["AUSTIN": ["KVUE", "KXAN", "KEYE", "KTBC", "KLRU", "KNVA", "KAKW"]]
    static let defaultMarket = "Austin"

    private static let quality = re("\\b(FHD|UHD|HD|SD|4K|8K|RAW|60\\s?FPS|50\\s?FPS|HEVC|H\\.?26[45]|LQ|HQ|BACKUP|VIP|MULTI|SUB)\\b")
    private static let decoration = re("[#*=_~]{2,}")
    private static let regionPrefix = re("^\\s*[A-Z]{2,4}\\s*[:|\\-–]\\s+", false)
    private static let brackets = re("[()\\[\\]{}|]")
    private static let dashes = re("\\s[-–:]\\s")
    private static let spaces = re("\\s{2,}")

    static func cleanName(_ raw: String) -> String {
        var n = decoration.replace(raw, with: " ")
        for _ in 0..<3 { n = regionPrefix.replace(n, with: "") }
        n = quality.replace(n, with: " ")
        n = brackets.replace(n, with: " ")
        n = dashes.replace(n, with: " ")
        n = spaces.replace(n, with: " ").trimmingCharacters(in: .whitespaces)
        return n.isEmpty ? raw.trimmingCharacters(in: .whitespaces) : n
    }

    private static func groupTail(_ g: String) -> String {
        let last = g.split(whereSeparator: { "|-:".contains($0) }).last.map(String.init) ?? g
        return tokens(last).first ?? ""
    }

    // clean, net, market for one channel
    static func annotate(name: String, group: String) -> (clean: String, net: String, market: String) {
        let clean = cleanName(name)
        let toks = tokens(clean)
        let tail = groupTail(group)
        var net = networks.contains(tail) && !toks.isEmpty ? tail : ""
        if net.isEmpty {
            for (i, t) in toks.enumerated() where networks.contains(t) {
                let after = i + 1 < toks.count ? toks[i + 1] : "", before = i > 0 ? toks[i - 1] : ""
                if national.contains(after) || national.contains(before) { continue }
                net = t
                break
            }
        }
        let market = net.isEmpty ? "" : toks.filter { $0 != net && !networks.contains($0) && !["TV", "LOCAL", "USA", "US"].contains($0) }.joined(separator: " ")
        return (clean, net, market)
    }

    static func isLocal(_ ch: Channel, home: String) -> Bool {
        if ch.net.isEmpty || ch.market.isEmpty { return true }
        var want = Set<String>()
        for w in home.split(separator: ",") {
            for t in tokens(String(w)) {
                want.insert(t)
                for a in marketAliases[t] ?? [] { want.insert(a) }
            }
        }
        if want.isEmpty { return true }
        return tokens(ch.market).contains { want.contains($0) }
    }

    // National channels plus your city's stations; a station naming no city is kept only for networks with no
    // station of yours.
    static func localFilter(_ list: [Channel], home: String) -> [Channel] {
        var found = Set<String>()
        for c in list where !c.net.isEmpty && !c.market.isEmpty && isLocal(c, home: home) { found.insert(c.net) }
        return list.filter { c in c.net.isEmpty || (!c.market.isEmpty ? isLocal(c, home: home) : !found.contains(c.net)) }
    }

    // ---- Duplicates ----
    private static let usStates = Set("AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC".split(separator: " ").map(String.init))
    private static let variant: Set<String> = ["BACKUP", "ALT", "ALTERNATE", "MIRROR", "SERVER", "S1", "S2", "S3", "LOCAL", "LIVE"]
    private static let foreign: Set<String> = ["LAT", "LATAM", "LATINO", "LATINA", "MX", "MEX", "MEXICO", "BR", "BRA", "BRASIL", "UK", "CA", "CAN", "AR", "ARG"]
    private static let callsign = re("^[KW][A-Z]{2,3}$", false)
    private static let callToCity: [String: String] = {
        var m: [String: String] = [:]
        for (city, calls) in marketAliases { for c in calls { m[c] = city } }
        return m
    }()

    static func isForeign(_ ch: Channel) -> Bool {
        let t = tokens("\(ch.name) \(ch.group)")
        return !t.contains("US") && !t.contains("USA") && t.contains { foreign.contains($0) }
    }

    static func regionScore(_ ch: Channel) -> Int {
        let t = tokens("\(ch.name) \(ch.group)")
        return (t.contains("US") || t.contains("USA") ? 30 : 0) - (t.contains { foreign.contains($0) } ? 30 : 0)
            - (t.contains("PLUS") || ch.name.contains("+") ? 20 : 0)
    }

    static func qualityOf(_ raw: String) -> Int {
        let t = Set(tokens(raw))
        if t.contains("BACKUP") { return -1 }
        if t.contains("LQ") { return 0 }
        if t.contains("SD") { return 1 }
        if t.contains("FHD") { return 5 }
        if t.contains("HD") { return 4 }
        if t.contains("4K") || t.contains("UHD") || t.contains("RAW") { return 3 }
        return 2
    }

    private static func stationKey(_ ch: Channel) -> String {
        let m = tokens(ch.market).filter { !usStates.contains($0) && !variant.contains($0) }
        let call = m.first { callsign.test($0) }
        let city = m.filter { !callsign.test($0) }
        if let call, let c = callToCity[call] { return c }
        if let known = city.first(where: { marketAliases[$0] != nil }) { return known }
        return call ?? city.joined(separator: " ")
    }

    static func dupeKey(_ ch: Channel) -> String {
        if !ch.net.isEmpty && !ch.market.isEmpty { return "\(ch.net)|\(stationKey(ch))" }
        if !ch.net.isEmpty { return "\(ch.net)|" }
        return tokens(ch.clean.isEmpty ? ch.name : ch.clean).filter { !variant.contains($0) && !foreign.contains($0) }.joined()
    }

    // One entry per station, in first-seen order. A favourite copy wins; the losing copies' streams become fallbacks.
    static func dedupe(_ list: [Channel], favorites: Set<String>) -> [Channel] {
        var groups: [String: [Int]] = [:]
        var order: [String] = []
        var singles: [(Int, Channel)] = []
        for (i, ch) in list.enumerated() {
            let key = dupeKey(ch)
            if key.isEmpty { singles.append((i, ch)); continue }
            if groups[key] == nil { order.append(key); groups[key] = [] }
            groups[key]!.append(i)
        }
        var out: [(Int, Channel)] = singles
        for key in order {
            var copies = groups[key]!.map { list[$0] }
            let home = copies.filter { !isForeign($0) }
            if !home.isEmpty && home.count < copies.count { copies = home }
            let ranked = copies.enumerated().map { j, c -> (Double, Int, Channel) in
                let s = Double((favorites.contains(c.id) ? 100 : 0) + qualityOf(c.name) + regionScore(c)) + (c.epgID.isEmpty ? 0 : 0.5)
                return (s, j, c)
            }.sorted { $0.0 != $1.0 ? $0.0 > $1.0 : $0.1 < $1.1 }
            var best = ranked[0].2
            let rest = ranked.dropFirst().map { $0.2 }
            best.sources += rest.flatMap(\.sources)
            if best.epgID.isEmpty, let id = rest.first(where: { !$0.epgID.isEmpty })?.epgID { best.epgID = id }
            out.append((groups[key]![0], best))
        }
        return out.sorted { $0.0 < $1.0 }.map { $0.1 }
    }
}

// What kind of programme is on (js/genre.js), for "On now" by genre.
enum Genre {
    static let all = ["Sports", "Movies", "News", "Kids", "Documentary", "Music", "Shows"]

    private static let rules: [(String, NSRegularExpression)] = [
        ("Sports", re("\\b(nfl|ncaa|nba|wnba|mlb|nhl|mls|ufc|wwe|aew|pga|lpga|nascar|indycar|f1|formula\\s?1|motogp|premier league|la liga|bundesliga|serie a|ligue 1|champions league|europa league|world cup|olympics?|wimbledon|sportscenter)\\b|\\bvs\\.?\\b")),
        ("Movies", re("\\b(movies?|films?|feature presentation)\\b")),
        ("News", re("\\b(news|newsroom|headlines|breaking|weather|forecast|nightly|world report|politics|cnn|msnbc|bloomberg|cnbc|newshour|sunrise|good morning)\\b")),
        ("Kids", re("\\b(kids?|cartoons?|animated|toons?|paw patrol|sesame|bluey|peppa|disney junior|nick(elodeon| jr)?|pbs kids|spongebob|looney)\\b")),
        ("Sports", re("\\b(tennis|golf|boxing|wrestling|cricket|rugby|racing|football|basketball|baseball|hockey|soccer|volleyball|lacrosse|softball|sports?|game ?day|playoffs?|bowl game|pre-?game|post-?game|halftime|highlights)\\b")),
        ("Documentary", re("\\b(documentary|docuseries|docu|history|nature|wildlife|planet|true crime|investigat|biography|how it'?s made|mysteries|expedition)\\b")),
        ("Music", re("\\b(music|concert|live in|top \\d+|hits|radio|mtv|vevo|karaoke|unplugged|billboard)\\b")),
        ("Movies", re("\\b(cinema|western|thriller|horror|sci-?fi|rom-?com|blockbuster)\\b")),
    ]
    private static let category: [(NSRegularExpression, String)] = [
        (re("sport"), "Sports"), (re("news|weather|current affairs"), "News"), (re("child|kid|cartoon|animat"), "Kids"),
        (re("movie|film|cinema"), "Movies"), (re("document|factual|nature|history|science"), "Documentary"), (re("music|concert"), "Music"),
    ]
    private static let movieNetwork = re("\\b(hbo|showtime|cinemax|starz|encore|epix|mgm\\+?|tcm|movies?|films?|cine|flix|paramount\\+? with showtime)\\b")
    private static let event = re("\\b(live|tonight|today|show|special|awards?|ceremony|festival|parade|marathon|coverage|news|report|hour|season|episodes?)\\b")

    private static func fromText(_ t: String) -> String? { rules.first { $0.1.test(t) }?.0 }

    static func of(_ p: Programme, channel ch: Channel) -> String {
        if !p.category.isEmpty, let g = category.first(where: { $0.0.test(p.category) }) { return g.1 }
        if let g = fromText("\(p.title) \(p.description.prefix(240))") { return g }
        if let g = fromText("\(ch.name) \(ch.group)") { return g }
        let mins = p.stop.timeIntervalSince(p.start) / 60
        if mins >= 80 && movieNetwork.test(ch.name) { return "Movies" }
        if mins >= 95 && !event.test(p.title) { return "Movies" }
        return "Shows"
    }
}

// "EN - The Matrix (1999) [Multi]" → ("The Matrix", 1999), as js/ratings.js parseTitle
enum Titles {
    // An episode's own title, as the web app's epTitle: "EN - Stick - S02E03 - Chip Off the Old Butch" →
    // "Chip Off the Old Butch" (the show and the number are already on the page)
    static func episode(_ raw: String, show: String, number: Int) -> String {
        func stripLang(_ x: String) -> String {
            x.replacingOccurrences(of: "^\\s*[A-Za-z]{2,3}\\s*[-:|]\\s+", with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespaces)
        }
        var n = stripLang(raw)
        n = n.replacingOccurrences(of: "^(?:.*?[-–:|]\\s*)?[Ss]\\d+\\s*[Ee]\\d+\\s*[-–:|]?\\s*", with: "", options: .regularExpression)
        let s = stripLang(show)
        if !s.isEmpty, n.lowercased().hasPrefix(s.lowercased()) {
            n = String(n.dropFirst(s.count)).replacingOccurrences(of: "^[\\s\\-–:|]+", with: "", options: .regularExpression)
        }
        n = n.trimmingCharacters(in: .whitespaces)
        return n.isEmpty ? "Episode \(number)" : n
    }

    private static let tags = re("\\[[^\\]]*\\]|\\{[^}]*\\}")
    private static let prefix = re("^\\s*(\\d{1,3}\\s*[-.)]\\s+|\\|?[A-Z]{2,3}\\|\\s*|[A-Z]{2,4}(\\s*\\|\\s*[A-Z0-9]+)?\\s*[-:|]\\s+|4K\\s*[-:|]\\s*)", false)
    private static let yearRe = re("(?:^|[\\s(\\-–])((?:19[2-9]|20[0-4])\\d)(?=$|[\\s)\\-–])")
    private static let parenYear = re("\\((?:19|20)\\d{2}\\)")
    private static let quality = re("\\b(4K|UHD|FHD|HD|SD|HDR10?|DV|1080p|2160p|720p|480p|x26[45]|HEVC|H ?26[45]|MULTI(?:[- ]?SUBS?)?|SUBS?|DUAL|VOSTFR|WEB-?DL|BluRay|BRRip|REMUX|EXTENDED|UNRATED|DIRECTORS? CUT)\\b")
    private static let edges = re("^[\\s\\-–:|]+|[\\s\\-–:|]+$")

    static func parse(_ raw: String) -> (title: String, year: Int) {
        var s = tags.replace(" \(raw) ", with: " ").replacingOccurrences(of: ".", with: " ").replacingOccurrences(of: "_", with: " ")
        for _ in 0..<3 { s = prefix.replace(s, with: " ") }
        var year = 0
        let ns = s as NSString
        let matches = yearRe.matches(in: s, range: NSRange(location: 0, length: ns.length))
        if let m = matches.last, m.range.location > 2 {
            year = Int(ns.substring(with: m.range(at: 1))) ?? 0
            s = ns.substring(to: m.range.location)
        }
        s = parenYear.replace(s, with: " ")
        s = quality.replace(s, with: " ")
        s = s.replacingOccurrences(of: "(", with: " ").replacingOccurrences(of: ")", with: " ")
        s = re("\\s+").replace(s, with: " ")
        s = edges.replace(s, with: "").trimmingCharacters(in: .whitespaces)
        return (s, year)
    }

    // The resume-point key the website uses (js/main.js progressKey), so films resume across devices
    static func progressKey(kind: VodKind, name: String, seriesName: String = "", season: Int = 0, episode: Int = 0) -> String {
        func show(_ n: String) -> String? {
            let t = parse(n)
            return t.title.isEmpty ? nil : "\(t.title.lowercased())|\(t.year == 0 ? "" : String(t.year))"
        }
        switch kind {
        case .episode: return show(seriesName).map { "s:\($0):S\(season)E\(episode)" } ?? name
        case .series: return show(name).map { "s:\($0)" } ?? name
        case .movie: return show(name).map { "m:\($0)" } ?? name
        }
    }
}
