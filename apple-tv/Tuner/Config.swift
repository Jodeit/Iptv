import Foundation

enum Config {
    // The hosted web app: its /api/ holds the encrypted profiles, and its QR links open the phone's linking screen.
    static let site = "https://iptv.jodeit.workers.dev"
    static let api = site + "/api/"
}

extension Data {
    // Base64url without padding, as the web app writes it (js/profiles.js b64u).
    init?(base64URL s: String) {
        var t = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while t.count % 4 != 0 { t += "=" }
        self.init(base64Encoded: t)
    }

    var base64URL: String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}

// What the device keeps: the profile's secret token (from which its id and key derive) and which playlist is open.
enum Store {
    private static let d = UserDefaults.standard
    static var token: String? {
        get { d.string(forKey: "profileToken") }
        set { d.set(newValue, forKey: "profileToken") }
    }
    static var profileName: String {
        get { d.string(forKey: "profileName") ?? "" }
        set { d.set(newValue, forKey: "profileName") }
    }
    static var playlistKey: String? {
        get { d.string(forKey: "playlistKey") }
        set { d.set(newValue, forKey: "playlistKey") }
    }
    // The live channel last watched, and whether the app opens straight on it
    static var lastChannel: String? {
        get { d.string(forKey: "lastChannel") }
        set { d.set(newValue, forKey: "lastChannel") }
    }
    // Where you left off: the tab, and whether a live channel was on screen when the app was last closed
    static var lastTab: Int {
        get { d.object(forKey: "lastTab") as? Int ?? 1 }
        set { d.set(newValue, forKey: "lastTab") }
    }
    static var wasWatching: Bool {
        get { d.object(forKey: "wasWatching") as? Bool ?? true }
        set { d.set(newValue, forKey: "wasWatching") }
    }
    static var resumeLast: Bool {
        get { d.object(forKey: "resumeLast") as? Bool ?? true }
        set { d.set(newValue, forKey: "resumeLast") }
    }
    static var lastCategory: String? {
        get { d.string(forKey: "lastCategory") }
        set { d.set(newValue, forKey: "lastCategory") }
    }
}

// Loose JSON number/string readers: Xtream panels send ids and timestamps as either.
func jsonString(_ v: Any?) -> String {
    switch v {
    case let s as String: return s
    case let n as NSNumber: return n.stringValue
    default: return ""
    }
}

func jsonInt(_ v: Any?) -> Int? {
    switch v {
    case let n as NSNumber: return n.intValue
    case let s as String: return Int(s) ?? Double(s).map { Int($0) }
    default: return nil
    }
}

func jsonDouble(_ v: Any?) -> Double? {
    switch v {
    case let n as NSNumber: return n.doubleValue
    case let s as String: return Double(s)
    default: return nil
    }
}

extension String {
    // JavaScript's encodeURIComponent, so stream URLs (which are also favourite ids) match the web app's byte for byte.
    var uriComponent: String {
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.!~*'()")
        return addingPercentEncoding(withAllowedCharacters: allowed) ?? self
    }
}
