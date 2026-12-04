import SwiftUI

// The live guide: categories on the left, their channels with what's on now and next on the right.
struct GuideView: View {
    @EnvironmentObject var app: AppModel
    @ObservedObject private var epgWatch = EPGWatch.shared
    @State private var category: Category?
    @State private var channels: [Channel] = []
    @State private var loading = false
    @State private var problem: String?
    @State private var playing: PlayRequest?
    @State private var showProfile = false

    struct PlayRequest: Identifiable { let id = UUID(); let list: [Channel]; let index: Int }

    var body: some View {
        HStack(alignment: .top, spacing: 50) {
            VStack(alignment: .leading, spacing: 20) {
                Button { showProfile = true } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(app.playlist?.name ?? "Tuner").font(.headline).lineLimit(1)
                        Text(app.profileName.isEmpty ? "Profile" : app.profileName).font(.caption).foregroundStyle(.secondary)
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        ForEach(app.categories) { c in
                            Button { select(c) } label: {
                                HStack {
                                    if c.isFavorites { Image(systemName: "star.fill").foregroundStyle(.yellow) }
                                    Text(c.name).lineLimit(1)
                                    Spacer()
                                    if c == category { Image(systemName: "chevron.right") }
                                }
                            }
                        }
                    }.padding(.vertical, 20).padding(.horizontal, 10)
                }
            }
            .frame(width: 520)

            VStack(alignment: .leading) {
                if loading {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let problem {
                    Text(problem).foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if channels.isEmpty {
                    Text(category?.isFavorites == true ? "No favourites yet. Star channels on your phone and they show up here."
                         : "Pick a category").foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollView {
                        LazyVStack(spacing: 12) {
                            ForEach(Array(channels.enumerated()), id: \.element.id) { i, ch in
                                Button { playing = PlayRequest(list: channels, index: i) } label: {
                                    ChannelRow(channel: ch, epg: app.epg, favorite: app.isFavorite(ch))
                                }
                                .onAppear { app.epg.want(ch, client: app.client) }
                            }
                        }.padding(.vertical, 20).padding(.horizontal, 10)
                    }
                }
            }
            .frame(maxWidth: .infinity)
        }
        .padding(.horizontal, 60)
        .padding(.top, 40)
        .fullScreenCover(item: $playing) { req in
            PlayerView(list: req.list, index: req.index).environmentObject(app)
        }
        .sheet(isPresented: $showProfile) { ProfileSheet().environmentObject(app) }
        .task(id: app.playlist?.key) {
            let saved = app.categories.first { $0.id == Store.lastCategory }
            let first = app.categories.first { !$0.isFavorites }
            let favs = app.categories.first { $0.isFavorites }
            if let pick = saved ?? (app.favorites.isEmpty ? first : favs) ?? first { select(pick) }
        }
    }

    private func select(_ c: Category) {
        category = c
        Store.lastCategory = c.id
        loading = true
        problem = nil
        Task {
            do {
                let list = try await app.channels(in: c)
                if category == c { channels = list }
            } catch {
                if category == c { problem = error.localizedDescription; channels = [] }
            }
            if category == c { loading = false }
        }
    }
}

// Repaints rows once a minute so the "now" bars move.
final class EPGWatch: ObservableObject {
    static let shared = EPGWatch()
    @Published var tick = Date()
    private var timer: Timer?
    init() { timer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in self?.tick = Date() } }
}

struct ChannelRow: View {
    let channel: Channel
    @ObservedObject var epg: EPGStore
    let favorite: Bool

    var body: some View {
        let nn = epg.nowNext(channel)
        HStack(spacing: 24) {
            Logo(url: channel.logo).frame(width: 120, height: 68)
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 10) {
                    Text(channel.name).font(.headline).lineLimit(1)
                    if favorite { Image(systemName: "star.fill").font(.caption).foregroundStyle(.yellow) }
                }
                if let now = nn.now {
                    Text("\(now.title)  ·  until \(now.stop.formatted(date: .omitted, time: .shortened))")
                        .font(.callout).foregroundStyle(.secondary).lineLimit(1)
                    ProgressView(value: min(1, max(0, Date().timeIntervalSince(now.start) / now.stop.timeIntervalSince(now.start))))
                        .frame(maxWidth: 500)
                }
                if let next = nn.next {
                    Text("Next \(next.start.formatted(date: .omitted, time: .shortened))  \(next.title)")
                        .font(.caption).foregroundStyle(.tertiary).lineLimit(1)
                }
            }
            Spacer()
        }
        .padding(.vertical, 6)
    }
}

struct Logo: View {
    let url: URL?
    var body: some View {
        AsyncImage(url: url) { img in
            img.resizable().scaledToFit()
        } placeholder: {
            Image(systemName: "tv").font(.title).foregroundStyle(.secondary)
        }
    }
}

// Playlist switcher and unlinking
struct ProfileSheet: View {
    @EnvironmentObject var app: AppModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 30) {
            Text("Profile “\(app.profileName)”").font(.title2).bold()
            if app.playlists.count > 1 {
                Text("Playlists").font(.headline)
                ForEach(app.playlists) { p in
                    Button {
                        dismiss()
                        Task { await app.open(p) }
                    } label: {
                        HStack { Text(p.name); Spacer(); if p == app.playlist { Image(systemName: "checkmark") } }
                    }
                }
            }
            Button("Reload channels") { dismiss(); if let p = app.playlist { Task { await app.open(p) } } }
            Button("Unlink this Apple TV", role: .destructive) { dismiss(); app.unlink() }
            Text("Tuner for Apple TV \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")")
                .font(.caption).foregroundStyle(.secondary)
        }
        .padding(60)
        .frame(width: 900)
    }
}
