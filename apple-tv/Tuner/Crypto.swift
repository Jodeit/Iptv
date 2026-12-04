import CryptoKit
import Foundation
import Security

enum CryptoError: LocalizedError {
    case keyGeneration(String), badToken, badBlob
    var errorDescription: String? {
        switch self {
        case .keyGeneration(let m): return "Couldn’t make a linking key: \(m)"
        case .badToken: return "The profile token from the phone isn’t valid."
        case .badBlob: return "The profile couldn’t be read (wrong key or damaged data)."
        }
    }
}

// The TV's one-time RSA key for linking (js/profiles.js tvRequest): the phone encrypts the profile token to its
// public half with RSA-OAEP / SHA-256, and the private half never leaves this device.
struct LinkKey {
    let privateKey: SecKey

    init() throws {
        let attrs: [String: Any] = [kSecAttrKeyType as String: kSecAttrKeyTypeRSA, kSecAttrKeySizeInBits as String: 2048]
        var err: Unmanaged<CFError>?
        guard let k = SecKeyCreateRandomKey(attrs as CFDictionary, &err) else {
            throw CryptoError.keyGeneration(err?.takeRetainedValue().localizedDescription ?? "unknown")
        }
        privateKey = k
    }

    // The public key as SubjectPublicKeyInfo (what WebCrypto's importKey('spki') expects). Apple exports the bare
    // PKCS#1 key, so the fixed SPKI header for a 2048-bit RSA key goes in front.
    func spki() throws -> Data {
        guard let pub = SecKeyCopyPublicKey(privateKey) else { throw CryptoError.keyGeneration("no public key") }
        var err: Unmanaged<CFError>?
        guard let pkcs1 = SecKeyCopyExternalRepresentation(pub, &err) as Data? else {
            throw CryptoError.keyGeneration(err?.takeRetainedValue().localizedDescription ?? "export failed")
        }
        guard pkcs1.count == 270 else { throw CryptoError.keyGeneration("unexpected key size \(pkcs1.count)") }
        let header: [UInt8] = [0x30, 0x82, 0x01, 0x22, 0x30, 0x0D, 0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x01,
                               0x01, 0x05, 0x00, 0x03, 0x82, 0x01, 0x0F, 0x00]
        return Data(header) + pkcs1
    }

    func decrypt(_ blob: Data) throws -> Data {
        var err: Unmanaged<CFError>?
        guard let pt = SecKeyCreateDecryptedData(privateKey, .rsaEncryptionOAEPSHA256, blob as CFData, &err) as Data? else {
            throw CryptoError.badBlob
        }
        return pt
    }
}

// A profile's id and AES key, derived from its token exactly as js/profiles.js deriveKeys does:
// id = hex(SHA-256("o3xr-profile-id:" + token)), key = HKDF-SHA256(token, salt "o3xr-profile", info "aes-gcm-256").
struct ProfileKeys {
    let id: String
    let key: SymmetricKey

    init(token: String) throws {
        guard let raw = Data(base64URL: token), !raw.isEmpty else { throw CryptoError.badToken }
        id = SHA256.hash(data: Data("o3xr-profile-id:".utf8) + raw).map { String(format: "%02x", $0) }.joined()
        key = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: raw), salt: Data("o3xr-profile".utf8),
                                     info: Data("aes-gcm-256".utf8), outputByteCount: 32)
    }

    // "iv.ciphertext+tag", both base64url (WebCrypto appends the 16-byte tag to the ciphertext).
    func decrypt(_ s: String) throws -> Data {
        let parts = s.split(separator: ".").map(String.init)
        guard parts.count == 2, let iv = Data(base64URL: parts[0]), let ct = Data(base64URL: parts[1]), ct.count >= 16 else {
            throw CryptoError.badBlob
        }
        let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: iv), ciphertext: ct.prefix(ct.count - 16), tag: ct.suffix(16))
        return try AES.GCM.open(box, using: key)
    }

    func encrypt(_ plain: Data) throws -> String {
        let box = try AES.GCM.seal(plain, using: key)
        return Data(box.nonce).base64URL + "." + (box.ciphertext + box.tag).base64URL
    }
}
