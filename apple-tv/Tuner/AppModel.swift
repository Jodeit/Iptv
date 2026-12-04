import Foundation
import SwiftUI

@MainActor
final class AppModel: ObservableObject {
    enum Phase: Equatable { case starting, linking, loading(String), ready, failed(String) }

    @Published var phase: Phase = .starting
    @Published private(set) var profileName = Store.profileName
    @Published private(set) var playlists: [Playlist] = []
    @Published private(set) var playlist: Playlist?
    @Published private(set) var categories: [Category] = []
    @Published private(set) var favorites: Set<String> = []
    let epg = EPGStore()
    private(set) var client: XtreamClient?
    private var doc: ProfileDoc?
    private var lastPull = Date.distantPast

    func start() async {
        guard let token = Store.token else { phase = .linking; return }
        phase = .loading("Opening your profile…")
        do {
            try await pull(token: token)
            let pick = playlists.first { $0.key == Store.playlistKey } ?? playlists.first { $0.url == doc?.lastURL } ?? playlists.first
            guard let pick else {
                phase = .failed("“\(profileName)” has no Xtream playlists yet. Add one on your phone (Settings → Sources), then try again.")
                return
            }
            await open(pick)
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    // A phone sent this profile (LinkView)
    func linked(token: String, name: String) async {
        Store.token = token
        Store.profileName = name
        Store.playlistKey = nil
        profileName = name
        await start()
    }

    func unlink() {
        Store.token = nil
        Store.profileName = ""
        Store.playlistKey = nil
        profileName = ""
        client = nil
        categories = []
        phase = .linking
    }

    private func pull(token: String) async throws {
        let keys = try ProfileKeys(token: token)
        guard let remote = try await SyncAPI.profile(id: keys.id) else {
            throw NSError(domain: "Tuner", code: 404, userInfo: [NSLocalizedDescriptionKey: "This profile was deleted on another device. Link a different one."])
        }
        let d = try ProfileDoc(data: keys.decrypt(remote.data))
        doc = d
        lastPull = Date()
        // Only Xtream accounts for now: plain M3U playlists come later
        playlists = d.playlists.filter { XtreamAccount(playlistURL: $0.url) != nil }
        favorites = d.favorites
    }

    // Back on screen: pick up favourites and playlists changed on the phone (at most every few minutes).
    func refreshProfile() async {
        guard phase == .ready, let token = Store.token, Date().timeIntervalSince(lastPull) > 180 else { return }
        try? await pull(token: token)
    }

    func open(_ p: Playlist) async {
        guard let account = XtreamAccount(playlistURL: p.url) else { return }
        phase = .loading("Signing in to \(p.name)…")
        let c = XtreamClient(account: account)
        do {
            try await c.login()
            phase = .loading("Loading channels…")
            let filter = doc?.contentFilter ?? ContentFilter(nil)
            let cats = try await c.liveCategories().filter { filter.keepsLive($0.name) }
            client = c
            playlist = p
            Store.playlistKey = p.key
            epg.reset()
            categories = [Category(id: Category.favoritesID, name: "Favourites")] + cats
            phase = .ready
        } catch {
            phase = .failed("\(p.name): \(error.localizedDescription)")
        }
    }

    func channels(in cat: Category) async throws -> [Channel] {
        guard let client else { return [] }
        if cat.isFavorites {
            let all = try await client.liveChannels(category: nil)
            return all.filter { favorites.contains($0.id) }
        }
        return try await client.liveChannels(category: cat.id)
    }

    func isFavorite(_ ch: Channel) -> Bool { favorites.contains(ch.id) }
}

// Now / next for the channels on screen, fetched one channel at a time as rows appear.
@MainActor
final class EPGStore: ObservableObject {
    @Published private(set) var listings: [Int: [Programme]] = [:]
    private var pending = Set<Int>()

    func reset() { listings = [:]; pending = [] }

    func want(_ ch: Channel, client: XtreamClient?) {
        guard let client, listings[ch.streamID] == nil, !pending.contains(ch.streamID) else { return }
        pending.insert(ch.streamID)
        Task {
            let list = await client.shortEPG(streamID: ch.streamID)
            listings[ch.streamID] = list
            pending.remove(ch.streamID)
        }
    }

    func nowNext(_ ch: Channel, at date: Date = Date()) -> (now: Programme?, next: Programme?) {
        let list = (listings[ch.streamID] ?? []).filter { $0.stop > date }
        guard let first = list.first else { return (nil, nil) }
        if first.start <= date { return (first, list.dropFirst().first) }
        return (nil, first)
    }
}
