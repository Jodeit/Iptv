import SwiftUI
import Combine

// Search across live channels (name and what's on now), movies and shows. The system search field on tvOS takes the
// on-screen keyboard and the Siri Remote's microphone (hold it and speak), so voice search comes with it.
struct SearchView: View {
    @EnvironmentObject var app: AppModel
    @EnvironmentObject var playback: Playback
    @State private var query = ""
    @State private var searched = ""      // what the results are for; trails the field while you speak or type
    @State private var settle: Task<Void, Never>?
    @State private var shelfTick = 0      // movies and shows arrive after the field is filled in: redraw when they do
    @ObservedObject private var siri = SiriRouter.shared

    var body: some View {
        let _ = shelfTick
        return NavigationStack {
            results
                .searchable(text: $query, prompt: "Channels, shows, games, movies")
                .navigationDestination(for: VodItem.self) { VodDetail(item: $0) }
                .task { app.startShelf(.movie); app.startShelf(.series) }
                .onAppear(perform: takeSiri)
                .onReceive(app.shelf(.movie).objectWillChange.merge(with: app.shelf(.series).objectWillChange)) { _ in
                    shelfTick &+= 1
                }
                .onChange(of: siri.search) { _, _ in takeSiri() }
                .onChange(of: query) { _, q in
                    // Wait for dictation or typing to pause, showing that a search is under way meanwhile
                    settle?.cancel()
                    settle = Task {
                        try? await Task.sleep(nanoseconds: 400_000_000)
                        if !Task.isCancelled { searched = q }
                    }
                }
        }
    }

    // Words Siri heard ("Search Tuner" → "Survivor") go straight into the field
    private func takeSiri() {
        guard let q = siri.search else { return }
        siri.search = nil
        query = q
        searched = q
    }

    private var words: [String] {
        searched.lowercased().split(separator: " ").map(String.init).filter { !$0.isEmpty }
    }

    private func hit(_ text: String) -> Bool {
        let t = text.lowercased()
        return !words.isEmpty && words.allSatisfy { t.contains($0) }
    }

    private var pending: Bool {
        query.trimmingCharacters(in: .whitespaces) != searched.trimmingCharacters(in: .whitespaces)
    }

    private var libraryLoading: Bool { app.shelf(.movie).loading || app.shelf(.series).loading }

    @ViewBuilder private var results: some View {
        if pending && !query.trimmingCharacters(in: .whitespaces).isEmpty {
            VStack(spacing: 24) {
                ProgressView().scaleEffect(1.5)
                Text("Searching for “\(query.trimmingCharacters(in: .whitespaces))”…").font(.title3)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if words.isEmpty {
            VStack(spacing: 20) {
                Image(systemName: "mic.fill").font(.system(size: 70)).foregroundStyle(.secondary)
                Text("Hold the microphone button and say a channel, team or title.").font(.title3)
                Text("Or from anywhere: hold it and say “Search Tuner”, or “Watch ESPN on Tuner”.")
                    .font(.callout).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            let live = app.channels.filter { ch in
                hit(ch.title) || app.nowNext(ch).now.map { hit($0.title) || (app.sports.match(ch, $0).map { hit($0.title) } ?? false) } == true
            }.prefix(40).map { $0 }
            let movies = app.shelf(.movie).items.filter { hit($0.title) }.prefix(40)
            let shows = app.shelf(.series).items.filter { hit($0.title) }.prefix(40)
            ScrollView {
                VStack(alignment: .leading, spacing: 30) {
                    if !live.isEmpty {
                        section("Live channels")
                        ScrollView(.horizontal, showsIndicators: false) {
                            LazyHStack(spacing: 30) {
                                ForEach(live) { ch in
                                    Button { playback.item = .live(live, live.firstIndex(of: ch) ?? 0) } label: {
                                        LiveSearchCard(channel: ch)
                                    }
                                    .buttonStyle(.card)
                                }
                            }.padding(.horizontal, 60).padding(.vertical, 20)
                        }
                    }
                    shelfRow("Movies", Array(movies))
                    shelfRow("Shows", Array(shows))
                    if libraryLoading {
                        HStack(spacing: 16) {
                            ProgressView()
                            Text("Still loading movies and shows, more results on the way…").foregroundStyle(.secondary)
                        }.padding(.horizontal, 60)
                    } else if live.isEmpty && movies.isEmpty && shows.isEmpty {
                        Text("Nothing found for “\(searched)”.").foregroundStyle(.secondary).padding(60)
                    }
                }
            }
        }
    }

    private func section(_ t: String) -> some View {
        Text(t).font(.title3).bold().padding(.horizontal, 60)
    }

    @ViewBuilder private func shelfRow(_ title: String, _ items: [VodItem]) -> some View {
        if !items.isEmpty {
            section(title)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 36) {
                    ForEach(items) { it in NavigationLink(value: it) { Poster(item: it) }.buttonStyle(.borderless) }
                }.padding(.horizontal, 60).padding(.vertical, 20)
            }
        }
    }
}

struct LiveSearchCard: View {
    @EnvironmentObject var app: AppModel
    let channel: Channel

    var body: some View {
        let nn = app.nowNext(channel)
        let game = nn.now.flatMap { app.sports.match(channel, $0) }
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 14) {
                Logo(url: channel.logo).frame(width: 90, height: 50)
                Text(channel.title).font(.headline).lineLimit(1)
            }
            Text(game?.title ?? nn.now?.title ?? "").font(.callout).lineLimit(2)
            if let now = nn.now { ProgressView(value: now.progress) }
        }
        .padding(20)
        .frame(width: 400, height: 190, alignment: .topLeading)
    }
}
