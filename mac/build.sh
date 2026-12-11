#!/bin/bash
# Builds Tidysum.app (decision 0038) on a Mac with the Xcode command line tools, into <out>
# (default dist/): Tidysum.app, Tidysum.zip (what install.sh adds to Applications) and Tidysum.dmg.
#
#   mac/build.sh [out]
#
# Unsigned (ad hoc) unless these are set, and then signed with a Developer ID and notarized:
#   MAC_SIGN_IDENTITY   e.g. "Developer ID Application: Example LLC (TEAMID1234)", in the keychain
#   APPLE_API_KEY_PATH, APPLE_API_KEY_ID, APPLE_API_ISSUER_ID
#                       an App Store Connect API key for notarytool (notarizes and staples)
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
out="$(mkdir -p "${1:-dist}" && cd "${1:-dist}" && pwd)"
version="$(cat "$root/mac/VERSION")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

app="$out/Tidysum.app"
rm -rf "$app" "$out/Tidysum.zip" "$out/Tidysum.dmg" "$out/notarized"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"

echo "Compiling (Apple silicon and Intel)"
for arch in arm64 x86_64; do
  xcrun swiftc -O -target "$arch-apple-macos13.5" -o "$work/Tidysum-$arch" "$root/mac/Tidysum.swift"
done
lipo -create -output "$app/Contents/MacOS/Tidysum" "$work/Tidysum-arm64" "$work/Tidysum-x86_64"

echo "Drawing the icon"
xcrun swift "$root/mac/icon.swift" "$work/AppIcon.iconset"
iconutil -c icns -o "$app/Contents/Resources/AppIcon.icns" "$work/AppIcon.iconset"

sed "s/@VERSION@/$version/g" "$root/mac/Info.plist" >"$app/Contents/Info.plist"
plutil -lint "$app/Contents/Info.plist" >/dev/null
# The installer the first launch runs; Tidysum then updates itself (decision 0037).
cp "$root/install.sh" "$app/Contents/Resources/install.sh"

identity="${MAC_SIGN_IDENTITY:-}"
notarize=""
if [ -n "$identity" ] && [ -n "${APPLE_API_KEY_PATH:-}" ] && [ -n "${APPLE_API_KEY_ID:-}" ] &&
  [ -n "${APPLE_API_ISSUER_ID:-}" ]; then
  notarize=1
fi

if [ -n "$identity" ]; then
  # Not the identity's name in the log: it names the account that signs.
  echo "Signing with the Developer ID"
  codesign --force --options runtime --timestamp --sign "$identity" "$app"
else
  echo "Signing ad hoc (not a Developer ID: fine when install.sh downloads it, blocked from a browser)"
  codesign --force --sign - "$app"
fi
codesign --verify --strict --verbose=2 "$app"

echo "Making Tidysum.dmg"
mkdir -p "$work/dmg"
ditto "$app" "$work/dmg/Tidysum.app"
ln -s /Applications "$work/dmg/Applications"
hdiutil create -quiet -volname Tidysum -srcfolder "$work/dmg" -fs HFS+ -format UDZO -ov "$out/Tidysum.dmg"
if [ -n "$identity" ]; then
  codesign --force --timestamp --sign "$identity" "$out/Tidysum.dmg"
fi

if [ -n "$notarize" ]; then
  echo "Notarizing (Apple checks it; a few minutes)"
  xcrun notarytool submit "$out/Tidysum.dmg" --key "$APPLE_API_KEY_PATH" \
    --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER_ID" --wait --timeout 30m
  xcrun stapler staple "$out/Tidysum.dmg"
  # The ticket covers the app inside too, so the app in the zip carries one as well.
  xcrun stapler staple "$app"
  spctl --assess --type execute --verbose=2 "$app"
  touch "$out/notarized"
fi

ditto -c -k --keepParent "$app" "$out/Tidysum.zip"
signed=no notarized=no
if [ -n "$identity" ]; then signed=yes; fi
if [ -n "$notarize" ]; then notarized=yes; fi
echo "Built Tidysum $version in $out (Developer ID: $signed, notarized: $notarized)"
