#!/bin/zsh
# Build the app (no slow .dmg) and install it into /Applications, replacing the old copy.
set -e
cd "$(dirname "$0")/.."
[ "$1" = "--no-build" ] || npx electron-builder --mac --dir
APP="dist/mac-arm64/Call Assistant.app"
[ -d "$APP" ] || { echo "build output missing: $APP"; exit 1; }
pkill -x "Call Assistant" 2>/dev/null || true      # quit the running copy
sleep 1
rm -rf "/Applications/Call Assistant.app"
ditto "$APP" "/Applications/Call Assistant.app"
xattr -dr com.apple.quarantine "/Applications/Call Assistant.app" 2>/dev/null || true
echo "Installed: /Applications/Call Assistant.app"
