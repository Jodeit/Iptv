import SwiftUI

// Search across live channels (name and what's on now), movies and shows. The system search field on tvOS takes the
// on-screen keyboard and the Siri Remote's microphone (hold it and speak), so voice search comes with it.
struct SearchView: View {
    @EnvironmentObject var app: AppModel
    @EnvironmentObject var playback: Playback
    @State private var query = ""
    @ObservedObject private var siri = SiriRouter.shared

    var body: some View {
        NavigationStack {
            results
                .searchable(text: $query, prompt: "Channels, shows, games, movies")
                .navigationDestination(for: VodItem.self) { VodDetail(item: $0) }
                .task { app.startShelf(.movie); app.startShelf(.series) }
                .onAppear(perform: takeSiri)
                .onChange(of: siri.search) { _, _ in takeSiri() }
        }
    }

    // Words Siri heard ("Search Tuner" → "Survivor") go straight into the field
    private func takeSiri() {
        guard let q = siri.search else { return }
        siri.search = nil
        query = q
    }

    private var words: [String] {
        query.lowercased().split(separator: " ").map(String.init).filter { !$0.isEmpty }
    }

    private func hit(_ text: String) -> Bool {
        let t = text.lowercased()
        return !words.isEmpty && words.allSatisfy { t.contains($0) }
    }

    @ViewBuilder private var results: some View {
        if words.isEmpty {
            Text("Hold the microphone button on the remote and say a channel, team or title.")
                .foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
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
                    if live.isEmpty && movies.isEmpty && shows.isEmpty {
                        Text("Nothing found for “\(query)”.").foregroundStyle(.secondary).padding(60)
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
