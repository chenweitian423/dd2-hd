#!/usr/bin/env bash
# Builds an unsigned (ad-hoc signed) iOS IPA for arm64 devices without an Xcode project.
# Runs on any macOS host with Xcode command line tools (use GitHub Actions on Windows).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_NAME="DD2HD"
MIN_IOS="15.0"

BUILD_DIR="$ROOT/build"
DIST_DIR="$ROOT/dist"
APP_DIR="$BUILD_DIR/Payload/$APP_NAME.app"
IPA_PATH="$DIST_DIR/${APP_NAME}-unsigned.ipa"

rm -rf "$BUILD_DIR"
mkdir -p "$APP_DIR" "$DIST_DIR"

SDK_PATH="$(xcrun --sdk iphoneos --show-sdk-path)"

echo "==> Xcode: $(xcodebuild -version | head -1)"
echo "==> swiftc: $(xcrun --sdk iphoneos swiftc --version 2>&1 | head -1)"
echo "==> sdk: $SDK_PATH"

xcrun --sdk iphoneos swiftc \
  -target "arm64-apple-ios${MIN_IOS}" \
  -sdk "$SDK_PATH" \
  -O -whole-module-optimization \
  -parse-as-library \
  -module-name "$APP_NAME" \
  "$ROOT"/Sources/*.swift \
  -o "$APP_DIR/$APP_NAME"

echo "==> bundle resources"
cp "$ROOT/Resources/Info.plist" "$APP_DIR/Info.plist"
cp "$ROOT"/Resources/Icon*.png "$APP_DIR/"
cp -R "$ROOT/Resources/web" "$APP_DIR/web"

echo "==> ad-hoc sign"
/usr/bin/codesign --force --sign - --timestamp=none "$APP_DIR"
/usr/bin/codesign --verify --verbose=2 "$APP_DIR"

echo "==> package IPA"
rm -f "$IPA_PATH"
( cd "$BUILD_DIR" && /usr/bin/zip -qry "$IPA_PATH" Payload )
ls -lh "$IPA_PATH"
/usr/bin/unzip -l "$IPA_PATH" | tail -n +1 | head -20
echo "IPA: $IPA_PATH"
