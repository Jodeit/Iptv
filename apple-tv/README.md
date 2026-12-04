# Tuner for Apple TV

A native tvOS app (SwiftUI) with its own guide, using VLC's engine so MKV, AVI, raw MPEG-TS and surround audio play
on the Apple TV itself. It shares profiles with the website: the TV shows a code, the phone sends the profile
encrypted to a key that never leaves the TV (same handshake as the Android TV app, see `js/profiles.js`), and the app
then reads the encrypted profile from `/api/profile/:id`. It talks to the IPTV provider directly, without the proxy.

## Build and run

Needs Xcode 15 or newer and Homebrew.

```sh
cd apple-tv
./setup.sh            # installs XcodeGen and CocoaPods if missing, generates the project, installs VLCKit, opens it
```

In Xcode: pick the **Tuner** target → Signing & Capabilities → your team, choose your Apple TV as the run
destination (Window → Devices and Simulators pairs it, Apple TV: Settings → Remotes and Devices → Remote App and
Devices), and press Run. `TEAM_ID=XXXXXXXXXX ./setup.sh` fills the team in for you.

Run `./setup.sh` again after pulling changes that add Swift files (the project is generated, not committed).

## What's in it

- Linking: scan the QR with a phone; a signed-in phone links the whole account (every profile), otherwise one profile
- Live: "On now" by genre from the provider's full guide (xmltv.php), the Scoreboard (ESPN scores matched to your
  channels), favourites; channels tidied like the website (clean names, one per station, your city's locals)
- Player: VLC's engine. Live: up/down change channel, click opens the guide over the picture. Films: left/right skip
- Movies and Shows: the profile's chosen folders merged, genres as chips, posters, details, seasons, resume points
- Channels: the provider's folders, and Settings (profile, playlist, unlink)

Not yet: writing favourites and resume points back to the profile, plain M3U playlists.
