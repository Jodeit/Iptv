import Foundation

// Streams an XMLTV file and keeps the programmes of the wanted channels inside a time window
// (the same as js/epg.js loadXmltv). Runs off the main thread; a big panel's file is tens of megabytes.
final class XMLTVParser: NSObject, XMLParserDelegate {
    private let ids: Set<String>
    private let from: Date, to: Date
    private var out: [String: [Programme]] = [:]
    private var channel = "", start: Date?, stop: Date?
    private var field = "", text = ""
    private var title = "", desc = "", category = ""
    private var inProgramme = false

    private init(ids: Set<String>, from: Date, to: Date) {
        self.ids = ids
        self.from = from
        self.to = to
    }

    static func parse(file: URL, ids: Set<String>, from: Date, to: Date) -> [String: [Programme]]? {
        guard let p = XMLParser(contentsOf: file) else { return nil }
        let d = XMLTVParser(ids: ids, from: from, to: to)
        p.delegate = d
        p.shouldResolveExternalEntities = false
        let ok = p.parse()
        if !ok && d.out.isEmpty { return nil }
        for k in d.out.keys { d.out[k]!.sort { $0.start < $1.start } }
        return d.out
    }

    // "20241203180000 +0000"
    private static let fmt: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyyMMddHHmmss Z"
        return f
    }()
    private static let plain: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyyMMddHHmmss"
        return f
    }()

    private static func time(_ s: String?) -> Date? {
        guard let s, s.count >= 14 else { return nil }
        return fmt.date(from: s) ?? plain.date(from: String(s.prefix(14)))
    }

    func parser(_ parser: XMLParser, didStartElement name: String, namespaceURI: String?, qualifiedName: String?, attributes: [String: String] = [:]) {
        if name == "programme" {
            channel = attributes["channel"] ?? ""
            inProgramme = ids.contains(channel)
            guard inProgramme else { return }
            start = Self.time(attributes["start"])
            stop = Self.time(attributes["stop"])
            if let a = start, let b = stop, b > from, a < to {} else { inProgramme = false }
            title = ""; desc = ""; category = ""
        } else if inProgramme, name == "title" || name == "desc" || name == "category" {
            field = name
            text = ""
        }
    }

    func parser(_ parser: XMLParser, foundCharacters string: String) {
        if !field.isEmpty { text += string }
    }

    func parser(_ parser: XMLParser, didEndElement name: String, namespaceURI: String?, qualifiedName: String?) {
        if name == field {
            let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
            switch field {
            case "title": if title.isEmpty { title = t }
            case "desc": if desc.isEmpty { desc = t }
            default: if category.isEmpty { category = t }
            }
            field = ""
        } else if name == "programme", inProgramme, let a = start, let b = stop {
            out[channel, default: []].append(Programme(title: title, description: desc, category: category, start: a, stop: b))
            inProgramme = false
        }
    }
}
