import Foundation

// Small regex helpers (Swift 5 mode, so no /regex/ literals) and the web app's tokenizer.
func re(_ pattern: String, _ caseInsensitive: Bool = true) -> NSRegularExpression {
    // swiftlint:disable:next force_try
    try! NSRegularExpression(pattern: pattern, options: caseInsensitive ? [.caseInsensitive] : [])
}

extension NSRegularExpression {
    func test(_ s: String) -> Bool {
        firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
    }

    func replace(_ s: String, with t: String) -> String {
        stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: t)
    }

    // Capture groups of the first match ("" for a group that didn't take part)
    func groups(_ s: String) -> [String]? {
        guard let m = firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) else { return nil }
        return (0..<m.numberOfRanges).map { i in
            Range(m.range(at: i), in: s).map { String(s[$0]) } ?? ""
        }
    }
}

// "US: ABC KVUE (Austin) HD" → ["US", "ABC", "KVUE", "AUSTIN", "HD"], like js/normalize.js tokens()
func tokens(_ s: String) -> [String] {
    s.uppercased().split(whereSeparator: { !($0.isASCII && ($0.isLetter || $0.isNumber)) }).map(String.init)
}
