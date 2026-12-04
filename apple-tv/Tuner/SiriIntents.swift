import AppIntents
import SwiftUI

// Siri: "Watch ESPN on Tuner", "Play NBC in Tuner", "Search Tuner". App Shortcuts need no setup on the TV; the
// phrases register when the app is installed, and the channel names are refreshed whenever a playlist loads.
// Each intent opens the app and leaves a request here; MainView carries it out once the channels are on screen.
@MainActor
final class SiriRouter: ObservableObject {
    static let shared = SiriRouter()
    enum Ask: Equatable { case play(String), search(String) }
    @Published var ask: Ask?
    @Published var search: String? // handed to the Search tab's field
}

// Matching a spoken channel name against the playlist: exact name first, then a name that starts with it, then one
// that contains it; favourites win ties, then the shorter name (so "ESPN" is ESPN, not ESPN Deportes).
enum ChannelFinder {
    static func key(_ s: String) -> String { s.lowercased().filter { $0.isLetter || $0.isNumber } }

    static func find(_ spoken: String, in list: [Channel], favorites: Set<String>) -> [Channel] {
        var q = key(spoken)
        if q.hasPrefix("channel"), q.count > 7 { q = String(q.dropFirst(7)) }
        guard !q.isEmpty else { return [] }
        let number = Int(q)
        var scored: [(ch: Channel, score: Int)] = []
        for ch in list {
            let names = [ch.title, ch.name, ch.net].map(key).filter { !$0.isEmpty }
            var s = 0
            if let number, ch.num == number { s = 4 }
            else if names.contains(q) { s = 3 }
            else if names.contains(where: { $0.hasPrefix(q) }) { s = 2 }
            else if q.count >= 3, names.contains(where: { $0.contains(q) }) { s = 1 }
            if s > 0 { scored.append((ch, s * 2 + (favorites.contains(ch.id) ? 1 : 0))) }
        }
        return scored.sorted { a, b in
            a.score != b.score ? a.score > b.score : a.ch.title.count < b.ch.title.count
        }.map(\.ch)
    }
}

struct ChannelEntity: AppEntity {
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Channel"
    static var defaultQuery = ChannelQuery()
    let id: String // the channel's id, or "say:<words>" when the channels hadn't loaded yet
    let name: String
    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }

    init(id: String, name: String) { self.id = id; self.name = name }
    init(_ ch: Channel) { self.init(id: ch.id, name: ch.title) }
    var spoken: String { id.hasPrefix("say:") ? String(id.dropFirst(4)) : name }
}

struct ChannelQuery: EntityStringQuery {
    @MainActor func entities(for identifiers: [String]) async throws -> [ChannelEntity] {
        let list = AppModel.shared?.channels ?? []
        return identifiers.map { id in
            list.first { $0.id == id }.map(ChannelEntity.init) ?? ChannelEntity(id: id, name: id.hasPrefix("say:") ? String(id.dropFirst(4)) : id)
        }
    }

    @MainActor func entities(matching string: String) async throws -> [ChannelEntity] {
        guard let app = AppModel.shared, !app.channels.isEmpty else { return [ChannelEntity(id: "say:" + string, name: string)] }
        // One answer, so Siri doesn't stop to ask "which one?" between East and West feeds
        guard let best = ChannelFinder.find(string, in: app.channels, favorites: app.favorites).first else { return [] }
        return [ChannelEntity(best)]
    }

    @MainActor func suggestedEntities() async throws -> [ChannelEntity] {
        guard let app = AppModel.shared else { return [] }
        let favs = app.channels.filter { app.favorites.contains($0.id) }
        let rest = app.channels.filter { !app.favorites.contains($0.id) }
        return (favs + rest).prefix(250).map(ChannelEntity.init)
    }
}

struct PlayChannelIntent: AppIntent {
    static var title: LocalizedStringResource = "Play a channel"
    static var description = IntentDescription("Tunes Tuner to a live channel.")
    static var openAppWhenRun = true

    @Parameter(title: "Channel", requestValueDialog: "Which channel?")
    var channel: ChannelEntity

    @MainActor func perform() async throws -> some IntentResult {
        SiriRouter.shared.ask = .play(channel.id)
        return .result()
    }
}

struct SearchTunerIntent: AppIntent {
    static var title: LocalizedStringResource = "Search Tuner"
    static var description = IntentDescription("Searches live channels, movies and shows.")
    static var openAppWhenRun = true

    @Parameter(title: "Search for", requestValueDialog: "What do you want to watch?")
    var query: String

    @MainActor func perform() async throws -> some IntentResult {
        SiriRouter.shared.ask = .search(query)
        return .result()
    }
}

struct TunerShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: PlayChannelIntent(), phrases: [
            "Play \(\.$channel) on \(.applicationName)",
            "Play \(\.$channel) in \(.applicationName)",
            "Watch \(\.$channel) on \(.applicationName)",
            "Watch \(\.$channel) in \(.applicationName)",
            "Put on \(\.$channel) in \(.applicationName)",
            "Watch TV on \(.applicationName)",
            "Play a channel on \(.applicationName)",
        ], shortTitle: "Play a channel", systemImageName: "tv")
        AppShortcut(intent: SearchTunerIntent(), phrases: [
            "Search \(.applicationName)",
            "Search in \(.applicationName)",
            "Find something on \(.applicationName)",
        ], shortTitle: "Search", systemImageName: "magnifyingglass")
    }
}
