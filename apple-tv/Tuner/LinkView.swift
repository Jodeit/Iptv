import CoreImage.CIFilterBuiltins
import SwiftUI

// First run: show a code and a QR. The phone (Tuner website → Settings, or scanning the QR) sends its profile,
// encrypted to a key that never leaves this Apple TV; then this screen asks before using it.
struct LinkView: View {
    @EnvironmentObject var app: AppModel
    @State private var code: String?
    @State private var offer: Offer?
    @State private var problem: String?
    @State private var attempt = 0

    struct Offer: Equatable { let token: String; let name: String; let session: String? }

    var body: some View {
        VStack(spacing: 50) {
            Text("Link Tuner to your phone").font(.largeTitle).bold()
            if let offer {
                Text("Use the profile “\(offer.name)” from your phone?").font(.title2)
                HStack(spacing: 40) {
                    Button("Use it") { Task { await app.linked(token: offer.token, name: offer.name, session: offer.session) } }
                    Button("Not mine") { self.offer = nil; attempt += 1 }
                }
            } else if let code {
                HStack(alignment: .center, spacing: 80) {
                    if let qr = qrImage("\(Config.site)/?tv=\(code)") {
                        Image(uiImage: qr).interpolation(.none).resizable().frame(width: 360, height: 360)
                            .padding(24).background(.white).clipShape(RoundedRectangle(cornerRadius: 24))
                    }
                    VStack(alignment: .leading, spacing: 28) {
                        Text("Scan this with your phone’s camera,").font(.title3)
                        Text("or open \(Config.site.replacingOccurrences(of: "https://", with: "")) on your phone, go to Settings and enter:")
                            .font(.title3).foregroundStyle(.secondary).frame(maxWidth: 800, alignment: .leading)
                        Text("\(code.prefix(4)) \(code.suffix(4))").font(.system(size: 96, weight: .bold, design: .monospaced))
                        Text("Your playlists, favourites and filters come across. Nothing to type here.")
                            .font(.callout).foregroundStyle(.secondary)
                    }
                }
            } else {
                ProgressView()
            }
            if let problem { Text(problem).foregroundStyle(.red) }
        }
        .padding(80)
        .task(id: attempt) { await waitForPhone() }
    }

    private func waitForPhone() async {
        while !Task.isCancelled && offer == nil {
            do {
                let key = try LinkKey()
                let reg = try await SyncAPI.registerTV(publicKey: try key.spki().base64URL)
                code = reg.code
                problem = nil
                let until = Date().addingTimeInterval(TimeInterval(reg.expiresIn))
                poll: while Date() < until && !Task.isCancelled {
                    try await Task.sleep(nanoseconds: 2_000_000_000)
                    switch await SyncAPI.pollTV(code: reg.code) {
                    case .waiting: continue
                    case .expired: break poll
                    case .blob(let b64, let s64):
                        await SyncAPI.forgetTV(code: reg.code)
                        guard let blob = Data(base64URL: b64),
                              let obj = try JSONSerialization.jsonObject(with: key.decrypt(blob)) as? [String: Any],
                              let token = obj["token"] as? String else { throw CryptoError.badBlob }
                        let session = s64.flatMap { Data(base64URL: $0) }.flatMap { try? key.decrypt($0) }.flatMap { String(data: $0, encoding: .utf8) }
                        let offer = Offer(token: token, name: (obj["name"] as? String) ?? "Profile", session: session)
                        // Sent by a signed-in phone: the account is yours already, so no need to ask. Loading takes
                        // this screen away, which cancels this task, so it runs in a task of its own (run here, the
                        // profile download was cancelled with it and the app stopped on "cancelled").
                        if session != nil {
                            let app = app
                            Task { await app.linked(token: offer.token, name: offer.name, session: session) }
                            return
                        }
                        self.offer = offer
                        return
                    }
                }
                if Task.isCancelled { await SyncAPI.forgetTV(code: reg.code) }
            } catch is CancellationError {
                return
            } catch {
                problem = error.localizedDescription
                try? await Task.sleep(nanoseconds: 5_000_000_000)
            }
        }
    }

    private func qrImage(_ text: String) -> UIImage? {
        let f = CIFilter.qrCodeGenerator()
        f.message = Data(text.utf8)
        f.correctionLevel = "M"
        guard let out = f.outputImage, let cg = CIContext().createCGImage(out, from: out.extent) else { return nil }
        return UIImage(cgImage: cg)
    }
}
