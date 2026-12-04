import SwiftUI

// Movies / Shows: one merged list from the profile's chosen folders, genres as chips, posters in a grid.
struct VodView: View {
    let kind: VodKind
    @EnvironmentObject var app: AppModel

    var body: some View {
        NavigationStack {
            VodGrid(shelf: app.shelf(kind))
                .task { app.startShelf(kind) }
                .toolbar(.hidden, for: .navigationBar)
                .navigationDestination(for: VodItem.self) { VodDetail(item: $0) }
        }
    }
}

struct VodGrid: View {
    @ObservedObject var shelf: VodShelf
    @State private var tag = ""
    @State private var sort = VodSort.added

    var body: some View {
        let chips = ChipRow(chips: [("sort", "Sort: \(sort.rawValue)"), ("", "All genres")] + shelf.tags.map { ($0, $0) },
                            selected: Binding(get: { tag }, set: { k in
                                if k == "sort" {
                                    let all = VodSort.allCases
                                    sort = all[((all.firstIndex(of: sort) ?? 0) + 1) % all.count]
                                } else { tag = k }
                            }))
        // One chip cycles the sort order; the genres follow. The chips scroll away with the posters (they used to stay
        // pinned while rows slid under them, and a press down from the tabs skipped past them).
        if let problem = shelf.problem {
            VStack(spacing: 0) { chips; Text(problem).foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity) }
        } else if shelf.items.isEmpty {
            VStack(spacing: 0) { chips; ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
        } else {
            let list = shelf.items(tag: tag, sort: sort)
            ScrollView {
                chips
                // 8 × 200 + 7 × 28 + 2 × 60 = 1916: fits the 1920-point screen with the chips' 60-point margin
                LazyVGrid(columns: Array(repeating: GridItem(.fixed(200), spacing: 28), count: 8), spacing: 36) {
                    ForEach(list.prefix(700)) { it in
                        NavigationLink(value: it) { Poster(item: it) }.buttonStyle(.borderless)
                    }
                }
                .padding(.horizontal, 60).padding(.vertical, 20)
                .focusSection()
                if shelf.loading { ProgressView().padding() }
            }
        }
    }
}

struct Poster: View {
    let item: VodItem
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            // A fixed 2:3 frame that the artwork fills, so every poster in a row lines up
            Color.gray.opacity(0.25)
                .frame(width: 200, height: 300)
                .overlay {
                    AsyncImage(url: item.poster) { $0.resizable().scaledToFill() } placeholder: {
                        Text(item.title).font(.caption).multilineTextAlignment(.center).padding()
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: 12))
            // Title and its year / rating together in a fixed block, so a one-line title doesn't leave the rating
            // floating halfway to the next row
            VStack(alignment: .leading, spacing: 2) {
                Text(item.title).font(.caption2).lineLimit(2)
                Text([item.year > 0 ? String(item.year) : "", item.rating > 0 ? String(format: "★ %.1f", item.rating) : ""].filter { !$0.isEmpty }.joined(separator: "  "))
                    .font(.caption2).foregroundStyle(.secondary)
            }
            .frame(width: 200, height: 92, alignment: .topLeading)
        }
    }
}

// A film's or show's page: plot, play or resume, and for a show its seasons and episodes
struct VodDetail: View {
    @EnvironmentObject var app: AppModel
    @EnvironmentObject var playback: Playback
    @State var item: VodItem
    @State private var episodes: [VodItem] = []
    @State private var season = 0
    @State private var loading = false
    @State private var problem: String?

    var body: some View {
        ScrollView {
            HStack(alignment: .top, spacing: 60) {
                AsyncImage(url: item.poster) { $0.resizable().scaledToFit() } placeholder: { Color.gray.opacity(0.2) }
                    .frame(width: 400, height: 600)
                VStack(alignment: .leading, spacing: 24) {
                    Text(item.title).font(.largeTitle).bold()
                    Text([item.year > 0 ? String(item.year) : "", item.runtime, item.genre, item.rating > 0 ? String(format: "★ %.1f", item.rating) : ""]
                        .filter { !$0.isEmpty }.joined(separator: "  ·  ")).foregroundStyle(.secondary)
                    if !item.plot.isEmpty { Text(item.plot).font(.body).lineLimit(8) }
                    if !item.cast.isEmpty { Text(item.cast).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
                    actions
                    if item.kind == .series { seasonsAndEpisodes }
                }
            }
            .padding(60)
        }
        .task { await load() }
    }

    @ViewBuilder private var actions: some View {
        if item.kind == .movie {
            HStack(spacing: 30) {
                if let at = app.resumePoint(item) {
                    Button("▶ Resume \(clock(at))") { playback.item = .vod(item, startAt: at) }
                    Button("From the start") { playback.item = .vod(item, startAt: 0) }
                } else {
                    Button("▶ Play") { playback.item = .vod(item, startAt: 0) }
                }
            }
        } else if let next = nextEpisode {
            Button("▶ \(app.resumePoint(next) != nil ? "Resume" : "Play") S\(next.season) E\(next.episode)") {
                playback.item = .vod(next, startAt: app.resumePoint(next) ?? 0)
            }
        } else if loading {
            ProgressView()
        } else if let problem {
            Text(problem).foregroundStyle(.secondary)
        }
    }

    // The episode in progress, else the first one
    private var nextEpisode: VodItem? {
        episodes.first { app.resumePoint($0) != nil } ?? episodes.first
    }

    private var seasons: [Int] { Array(Set(episodes.map(\.season))).sorted() }

    @ViewBuilder private var seasonsAndEpisodes: some View {
        if seasons.count > 1 {
            ScrollView(.horizontal) {
                HStack(spacing: 20) {
                    ForEach(seasons, id: \.self) { s in
                        Button("Season \(s)") { season = s }.tint(s == season ? .accentColor : nil)
                    }
                }.padding(.vertical, 10)
            }
        }
        LazyVStack(alignment: .leading, spacing: 14) {
            ForEach(episodes.filter { $0.season == season }) { ep in
                Button { playback.item = .vod(ep, startAt: app.resumePoint(ep) ?? 0) } label: {
                    HStack(spacing: 20) {
                        Text("E\(ep.episode)").font(.headline).frame(width: 70, alignment: .leading)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(ep.name).font(.headline).lineLimit(1)
                            if !ep.plot.isEmpty { Text(ep.plot).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
                        }
                        Spacer()
                        if let at = app.resumePoint(ep) { Text("▶ \(clock(at))").font(.caption).foregroundStyle(.secondary) }
                        if !ep.runtime.isEmpty { Text(ep.runtime).font(.caption).foregroundStyle(.secondary) }
                    }
                }
            }
        }
    }

    private func load() async {
        guard let client = app.client, !loading, episodes.isEmpty else { return }
        loading = true
        if item.kind == .movie {
            item = await client.movieInfo(item)
        } else {
            do {
                let r = try await client.episodes(item, tmdbKey: app.tmdbKey)
                item = r.show
                episodes = r.episodes
                season = nextEpisode?.season ?? seasons.first ?? 0
                if episodes.isEmpty { problem = "No episodes listed." }
            } catch {
                problem = "Couldn’t load episodes: \(error.localizedDescription)"
            }
        }
        loading = false
    }
}

func clock(_ secs: Double) -> String {
    let s = Int(secs)
    return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, s % 3600 / 60, s % 60) : String(format: "%d:%02d", s / 60, s % 60)
}
