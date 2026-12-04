import Foundation

// The last channel list per playlist, on the TV's own storage, so launch doesn't wait on the provider.
enum ChannelCache {
    // Named by a stable hash of the playlist key (the key can be the playlist address, login included)
    private static func file(_ key: String) -> URL {
        var h: UInt64 = 5381
        for b in key.utf8 { h = (h &* 33) ^ UInt64(b) }
        return FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("channels-\(String(h, radix: 16)).json")
    }

    static func load(key: String) -> [Channel]? {
        guard let data = try? Data(contentsOf: file(key)) else { return nil }
        return try? JSONDecoder().decode([Channel].self, from: data)
    }

    static func save(_ list: [Channel], key: String) {
        guard let data = try? JSONEncoder().encode(list) else { return }
        try? data.write(to: file(key), options: .atomic)
    }
}
