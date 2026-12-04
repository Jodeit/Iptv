import Foundation

// The web app's profile server (proxy/profiles-api.js). It only ever sees ciphertext.
struct ProfileRef: Identifiable, Hashable {
    let token: String
    let name: String
    var id: String { token }
}

enum SyncAPI {
    struct HTTPError: LocalizedError {
        let status: Int
        var errorDescription: String? { "The Tuner server answered HTTP \(status)." }
    }

    static func call(_ path: String, method: String = "GET", body: [String: Any]? = nil, bearer: String? = nil) async throws -> (Int, [String: Any]) {
        var req = URLRequest(url: URL(string: Config.api + path)!, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.httpMethod = method
        if let bearer { req.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization") }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "content-type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, res) = try await URLSession.shared.data(for: req)
        let status = (res as? HTTPURLResponse)?.statusCode ?? 0
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return (status, json)
    }

    // ---- Linking (the TV asks, the phone answers) ----
    static func registerTV(publicKey: String) async throws -> (code: String, expiresIn: Int) {
        let (status, json) = try await call("tv", method: "POST", body: ["pub": publicKey])
        guard status == 200, let code = json["code"] as? String else { throw HTTPError(status: status) }
        return (code, jsonInt(json["expiresIn"]) ?? 600)
    }

    // blob: the phone's active profile ({ token, name }); sessionBlob: its account session, when the phone is signed in.
    // Both RSA-OAEP encrypted to this TV's key.
    enum Poll { case waiting, expired, blob(String, session: String?) }

    static func pollTV(code: String) async -> Poll {
        guard let (status, json) = try? await call("tv/\(code)") else { return .waiting }
        if status == 404 { return .expired }
        if status == 200, let blob = json["blob"] as? String { return .blob(blob, session: json["sessionBlob"] as? String) }
        return .waiting
    }

    // The signed-in account's profiles; nil when the session has ended (401), throws when offline.
    static func accountProfiles(session: String) async throws -> (name: String, profiles: [ProfileRef])? {
        let (status, json) = try await call("account", bearer: session)
        if status == 401 || status == 403 { return nil }
        guard status == 200 else { throw HTTPError(status: status) }
        let list = (json["profiles"] as? [[String: Any]] ?? []).compactMap { p -> ProfileRef? in
            guard let t = p["token"] as? String else { return nil }
            return ProfileRef(token: t, name: (p["name"] as? String) ?? "Profile")
        }
        return ((json["name"] as? String) ?? (json["email"] as? String) ?? "", list)
    }

    static func forgetTV(code: String) async {
        _ = try? await call("tv/\(code)", method: "DELETE")
    }

    // ---- Profiles ----
    // nil when the profile was deleted on another device.
    static func profile(id: String) async throws -> (version: Int, data: String)? {
        let (status, json) = try await call("profile/\(id)")
        if status == 404 { return nil }
        guard status == 200, let data = json["data"] as? String else { throw HTTPError(status: status) }
        return (jsonInt(json["version"]) ?? 0, data)
    }
}
