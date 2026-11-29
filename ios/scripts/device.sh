#!/bin/bash
# Build BC Voice and install it on the iPhone. Run it on the Mac, from anywhere:
#
#   ~/bridge-commander/ios/scripts/device.sh
#
# Free (Personal Team) signing expires after 7 days; running this again
# re-signs and reinstalls. The app's settings survive a reinstall.
#
# Env (all optional):
#   BC_TEAM    your Team ID (10 chars). Default: read from your Apple Development cert.
#   BC_DEVICE  device name or id for devicectl. Default: the first connected iPhone.
set -euo pipefail
cd "$(dirname "$0")/.."
eval "$(/opt/homebrew/bin/brew shellenv 2>/dev/null)" || true

TEAM="${BC_TEAM:-}"
if [ -z "$TEAM" ]; then
  # The Team ID is the OU of the "Apple Development" certificate Xcode made for you.
  TEAM=$(security find-certificate -c "Apple Development" -p 2>/dev/null \
    | openssl x509 -noout -subject 2>/dev/null | sed -n 's/.*OU *= *\([A-Z0-9]\{10\}\).*/\1/p' | head -1 || true)
fi
[ -n "$TEAM" ] || { echo "No Team ID. Sign in to Xcode (Settings → Accounts) first, or set BC_TEAM." >&2; exit 1; }

DEVICE="${BC_DEVICE:-}"
if [ -z "$DEVICE" ]; then
  J=$(mktemp); xcrun devicectl list devices --json-output "$J" >/dev/null 2>&1 || true
  # The first real (not simulated) iPhone that is paired.
  DEVICE=$(python3 -c 'import json,sys
for d in json.load(open(sys.argv[1]))["result"]["devices"]:
    p = d.get("properties", {}); h = p.get("hardware", {})
    if h.get("platform") == "iOS" and h.get("reality") == "physical" and p.get("connection", {}).get("pairingState") == "paired":
        print(d["identifier"]); break' "$J" 2>/dev/null || true); rm -f "$J"
fi
[ -n "$DEVICE" ] || { echo "No iPhone found. Plug it in, unlock it, trust this Mac." >&2; xcrun devicectl list devices; exit 1; }

# Over SSH the login keychain is locked and codesign hangs or fails. Locally it's a no-op.
if [ -n "${SSH_CONNECTION:-}" ]; then
  echo "→ unlocking the login keychain (your Mac password)"
  security unlock-keychain ~/Library/Keychains/login.keychain-db
fi

echo "→ team $TEAM, device $DEVICE"
xcodegen generate -q
xcodebuild -project BCVoice.xcodeproj -scheme BCVoice -configuration Release \
  -destination 'generic/platform=iOS' -derivedDataPath build/device \
  -allowProvisioningUpdates DEVELOPMENT_TEAM="$TEAM" -quiet build
APP=build/device/Build/Products/Release-iphoneos/BCVoice.app
xcrun devicectl device install app --device "$DEVICE" "$APP"
echo "✓ installed. Valid until $(date -v+7d '+%a %d %b') — run this again before then."
