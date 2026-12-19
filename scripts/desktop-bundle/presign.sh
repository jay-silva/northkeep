#!/usr/bin/env bash
# Notarization rejects any unsigned Mach-O in the bundle. Tauri signs the
# app, frameworks, and executables — but not arbitrary .node files inside
# Resources/.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STAGE="$REPO_ROOT/apps/desktop/src-tauri/server-tree"
BIN_DIR="$REPO_ROOT/apps/desktop/src-tauri/binaries"

if [ -z "${APPLE_SIGNING_IDENTITY:-}" ]; then
  echo "presign: APPLE_SIGNING_IDENTITY not set — skipping (unsigned local build)"
  exit 0
fi

if [ ! -d "$STAGE" ]; then
  echo "presign: $STAGE missing — run stage-server.sh first" >&2
  exit 1
fi

count=0
while IFS= read -r -d '' addon; do
  codesign --force --sign "$APPLE_SIGNING_IDENTITY" --options runtime --timestamp "$addon"
  count=$((count + 1))
done < <(find "$STAGE" -name "*.node" -type f -print0)
echo "presign: signed $count native addon(s) in server-tree/"

for node_bin in "$BIN_DIR"/northkeep-server-*; do
  [ -f "$node_bin" ] || continue
  codesign --force --sign "$APPLE_SIGNING_IDENTITY" --options runtime --timestamp \
    --entitlements "$REPO_ROOT/apps/desktop/src-tauri/entitlements.plist" "$node_bin"
  echo "presign: signed $(basename "$node_bin")"
done

helper="$REPO_ROOT/apps/desktop/src-tauri/keep-watch-helper/ai.northkeep.keepwatch-helper"
if [ -f "$helper" ]; then
  codesign --force --sign "$APPLE_SIGNING_IDENTITY" --identifier ai.northkeep.keepwatch-helper --options runtime --timestamp "$helper"
  echo "presign: signed the Keep Watch helper"
fi

echo "presign: done (identity from APPLE_SIGNING_IDENTITY; value not shown)"
