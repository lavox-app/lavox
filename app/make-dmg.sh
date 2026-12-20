#!/bin/bash
# Builds Lavox Hub and packs it into Lavox-Hub.dmg (Apple Silicon).
#
#   ./make-dmg.sh [output-folder]
#
# Signs with LAVOX_CERT (a signing identity's name or hash) or ad-hoc. Neither
# is notarized by Apple: after downloading, macOS asks for "Open Anyway" once.
# The notarized build is made by .github/workflows/release-macos.yml.
# Google Calendar needs LAVOX_DESKTOP_CLIENT_ID/SECRET at build time; they are
# left out on purpose unless LAVOX_WITH_CALENDAR=1 is set.
set -euo pipefail
cd "$(dirname "$0")"
OUT="$(mkdir -p "${1:-.}" && cd "${1:-.}" && pwd)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/tmp/hangar-cargo-target}" MACOSX_DEPLOYMENT_TARGET=13.0
[ "${LAVOX_WITH_CALENDAR:-}" = 1 ] || unset LAVOX_DESKTOP_CLIENT_ID LAVOX_DESKTOP_CLIENT_SECRET

# Keep the builder's home folder out of the binary (panic and assert messages).
export RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=$HOME=~"
export CFLAGS="${CFLAGS:-} -ffile-prefix-map=$HOME=~" CXXFLAGS="${CXXFLAGS:-} -ffile-prefix-map=$HOME=~"

BUILT="$CARGO_TARGET_DIR/release/bundle/macos/Lavox Hub.app"
rm -rf "$BUILT"
node ./node_modules/vite/bin/vite.js build
node ./node_modules/@tauri-apps/cli/tauri.js build --bundles app --config '{"build":{"beforeBuildCommand":""}}'

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
APP="$STAGE/Lavox Hub.app"
cp -R "$BUILT" "$APP"
xattr -cr "$APP"
codesign --force --sign "${LAVOX_CERT:--}" "$APP/Contents/Resources/helpers/syscap"
codesign --force --sign "${LAVOX_CERT:--}" --identifier live.plansmart.hangar "$APP"
codesign --verify --deep --strict "$APP"
ln -s /Applications "$STAGE/Applications"

rm -f "$OUT/Lavox-Hub.dmg"
hdiutil create -volname "Lavox Hub" -srcfolder "$STAGE" -format UDZO -quiet "$OUT/Lavox-Hub.dmg"
(cd "$OUT" && shasum -a 256 Lavox-Hub.dmg > Lavox-Hub.dmg.sha256 && cat Lavox-Hub.dmg.sha256)
