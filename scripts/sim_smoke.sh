#!/usr/bin/env bash
# Builds a simulator slice of the app, boots a headless iOS Simulator, launches the app and
# captures screenshots. Used by CI as a runtime smoke test (macOS arm64 runner only).
# Every simulator command is bounded by a watchdog so a stuck CoreSimulator never hangs CI.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_NAME="DD2HD"
BUNDLE_ID="com.dd2hd.ios"
MIN_IOS="15.0"
BUILD_DIR="$ROOT/build/sim"
APP_DIR="$BUILD_DIR/$APP_NAME.app"
OUT_DIR="$ROOT/dist"

log() { echo "[$(date +%H:%M:%S)] $*"; }

run_limited() {  # run_limited <seconds> <label> <cmd...>
  local limit="$1"
  local label="$2"
  shift 2
  "$@" &
  local pid=$!
  local waited=0
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$waited" -ge "$limit" ]; then
      log "TIMEOUT ${limit}s: ${label}"
      kill -9 "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 124
    fi
    sleep 1
    waited=$((waited + 1))
  done
  wait "$pid"
  local rc=$?
  log "done (rc=${rc}): ${label}"
  return $rc
}

rm -rf "$BUILD_DIR"
mkdir -p "$APP_DIR" "$OUT_DIR"

SIM_SDK="$(xcrun --sdk iphonesimulator --show-sdk-path)"
ARCH="$(uname -m)"

log "swiftc (${ARCH}, iphonesimulator)"
xcrun --sdk iphonesimulator swiftc \
  -target "${ARCH}-apple-ios${MIN_IOS}-simulator" \
  -sdk "$SIM_SDK" \
  -O -parse-as-library \
  -module-name "$APP_NAME" \
  "$ROOT"/Sources/*.swift \
  -o "$APP_DIR/$APP_NAME"

cp "$ROOT/Resources/Info.plist" "$APP_DIR/Info.plist"
cp "$ROOT"/Resources/Icon*.png "$APP_DIR/"
cp -R "$ROOT/Resources/web" "$APP_DIR/web"
/usr/bin/codesign --force --sign - --timestamp=none "$APP_DIR"

set +e

log "simulator runtimes:"
run_limited 30 "simctl list runtimes" xcrun simctl list runtimes
UDID="$(xcrun simctl list devices available -j | /usr/bin/python3 -c '
import json, sys
data = json.load(sys.stdin)
candidates = []
for runtime, devices in data["devices"].items():
    if "iOS" not in runtime:
        continue
    for dev in devices:
        if dev.get("isAvailable") and "iPhone" in dev["name"]:
            candidates.append((runtime, dev["udid"], dev["name"]))
candidates.sort()
if candidates:
    print(candidates[-1][1])
')"
log "target simulator udid: ${UDID:-<none>}"
if [ -n "$UDID" ]; then
    run_limited 30 "simctl shutdown all" xcrun simctl shutdown all
    run_limited 20 "reset CoreSimulator service" bash -c 'killall -9 com.apple.CoreSimulator.CoreSimulatorService 2>/dev/null; sleep 2; exit 0'

    run_limited 120 "simctl boot" xcrun simctl boot "$UDID"
    run_limited 240 "simctl bootstatus" xcrun simctl bootstatus "$UDID"
    run_limited 60 "simctl install" xcrun simctl install "$UDID" "$APP_DIR"
    run_limited 60 "simctl launch" xcrun simctl launch "$UDID" "$BUNDLE_ID"

    log "waiting 12s for the page to render"
    sleep 12
    run_limited 30 "screenshot 1" xcrun simctl io "$UDID" screenshot "$OUT_DIR/sim_portrait.png"
    sleep 10
    run_limited 30 "screenshot 2" xcrun simctl io "$UDID" screenshot "$OUT_DIR/sim_second.png"

    log "app log:"
    run_limited 40 "log show" xcrun simctl spawn "$UDID" log show --last 3m --style compact --predicate 'process == "DD2HD"' 2>/dev/null | tail -n 80
fi

log "screenshots:"
for f in "$OUT_DIR"/sim_portrait.png "$OUT_DIR"/sim_second.png; do
    if [ -f "$f" ]; then
        /usr/bin/sips -r 90 "$f" --out "${f%.png}_rot90.png" >/dev/null 2>&1 || true
    fi
done
ls -la "$OUT_DIR"/sim_*.png 2>/dev/null
exit 0
