import SwiftUI

// Channels: the provider's folders on the left, their channels with what's on now and next on the right.
struct GuideView: View {
    @EnvironmentObject var app: AppModel
    @EnvironmentObject var playback: Playback
    @State private var group: String?

    var body: some View {
        HStack(alignment: .top, spacing: 50) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if !app.favoriteChannels.isEmpty { folder("★ Favourites", key: "") }
                    ForEach(app.groups) { g in folder(g.name, key: g.id) }
                }
                .padding(.vertical, 20).padding(.horizontal, 10)
            }
            .frame(width: 520)
            .focusSection()

            let list = channels
            ChannelList(channels: list) { ch, l in playback.item = .live(l, l.firstIndex(of: ch) ?? 0) }
                .frame(maxWidth: .infinity)
        }
        .padding(.leading, 60)
        .onAppear {
            if group == nil { group = app.favoriteChannels.isEmpty ? app.groups.first?.id : "" }
        }
    }

    private var channels: [Channel] {
        guard let group else { return [] }
        return group.isEmpty ? app.favoriteChannels : app.channels(inGroup: group)
    }

    private func folder(_ name: String, key: String) -> some View {
        Button { group = key } label: {
            HStack {
                Text(name).lineLimit(1)
                Spacer()
                if key == group { Image(systemName: "chevron.right") }
            }
        }
    }
}

struct ChannelRow: View {
    @EnvironmentObject var app: AppModel
    let channel: Channel
    let favorite: Bool

    var body: some View {
        let nn = app.nowNext(channel)
        HStack(spacing: 24) {
            Logo(url: channel.logo).frame(width: 120, height: 68)
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 10) {
                    Text(channel.title).font(.headline).lineLimit(1)
                    if favorite { Image(systemName: "star.fill").font(.caption).foregroundStyle(.yellow) }
                }
                if let now = nn.now {
                    Text("\(now.title)  ·  until \(now.stop.formatted(date: .omitted, time: .shortened))")
                        .font(.callout).foregroundStyle(.secondary).lineLimit(1)
                    ProgressView(value: now.progress).frame(maxWidth: 500)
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
