#!/bin/sh
# One-time setup (and after pulling changes that add files): generates the Xcode project and installs the VLC engine.
# Optional: TEAM_ID=ABCDE12345 ./setup.sh fills in your Apple developer team so signing works without a click.
set -e
# CocoaPods crashes (Encoding::CompatibilityError) when the shell has no UTF-8 locale
export LANG="${LANG:-en_US.UTF-8}" LC_ALL="${LC_ALL:-en_US.UTF-8}"
cd "$(dirname "$0")"
command -v xcodegen >/dev/null 2>&1 || brew install xcodegen
command -v pod >/dev/null 2>&1 || brew install cocoapods
TEAM_ID="${TEAM_ID:-}" xcodegen generate
pod install
[ -n "$NO_OPEN" ] || open Tuner.xcworkspace
