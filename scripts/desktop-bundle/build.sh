#!/usr/bin/env bash
# Linux uses tauri.linux.bundle.conf.json, which is
# NOT named tauri.linux.conf.json: Tauri auto-merges that name into every
# Linux invocation, including `tauri dev`.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HERE="$REPO_ROOT/scripts/desktop-bundle"

ENV_LOCAL="$HERE/.env.local"
if [ -f "$ENV_LOCAL" ]; then
  set -a; . "$ENV_LOCAL"; set +a
  echo "build: loaded signing credentials from scripts/desktop-bundle/.env.local"
fi

if ! command -v cargo >/dev/null 2>&1 && [ -x "$HOME/.cargo/bin/cargo" ]; then
  export PATH="$HOME/.cargo/bin:$PATH"
fi

echo "==> [1/5] Building the workspace (pnpm build)"
pnpm --dir "$REPO_ROOT" build

echo "==> [2/5] Fetching the pinned Node sidecar"
"$HERE/fetch-node.sh"

echo "==> [3/5] Staging the production server tree"
"$HERE/stage-server.sh"

if [ "$(uname -s)" = "Darwin" ]; then
  "$HERE/build-keep-watch-helper.sh"
fi

echo "==> [4/5] Pre-signing native binaries (skips when unsigned)"
"$HERE/presign.sh"

echo "==> [5/5] tauri build"
if [ -n "${APPLE_SIGNING_IDENTITY:-}" ]; then
  echo "    signing enabled (identity from env, not shown)"
  if [ -n "${APPLE_API_KEY:-}" ] && [ -n "${APPLE_API_ISSUER:-}" ]; then
    echo "    notarization enabled (App Store Connect API key flow)"
    # Tauri notarizes the .app itself, reading credentials from the environment,
    # and its own precedence is not ours to assume. Take the password out of the
    # environment entirely so NO step, ours or Tauri's, can put an app-specific
    # password on a long-running argv where `ps` can read it. The key file is
    # the credential from here on.
    unset APPLE_ID APPLE_PASSWORD
  elif [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_PASSWORD:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ]; then
    echo "    notarization enabled (Apple ID flow)"
  else
    echo "    NOTE: no notarization credentials in env — the DMG will be signed but NOT notarized"
  fi
else
  if [ "$(uname -s)" = "Linux" ]; then
    echo "    building UNSIGNED Linux bundles (AppImage and deb; not a public release)"
  else
    echo "    APPLE_SIGNING_IDENTITY not set — building UNSIGNED (local test only)"
  fi
fi

cd "$REPO_ROOT/apps/desktop"
case "$(uname -s)" in
  Darwin) BUNDLE_CONFIG="src-tauri/tauri.bundle.conf.json" ;;
  Linux) BUNDLE_CONFIG="src-tauri/tauri.linux.bundle.conf.json" ;;
  *)
    echo "build: unsupported OS $(uname -s)" >&2
    exit 1
    ;;
esac
./node_modules/.bin/tauri build --config "$BUNDLE_CONFIG" "$@"

if [ "$(uname -s)" = "Darwin" ] && [ -n "${APPLE_SIGNING_IDENTITY:-}" ]; then
  APP_BUILT="$(ls -d "$REPO_ROOT/apps/desktop/src-tauri/target/release/bundle/macos/"*.app 2>/dev/null | head -1)"
  if [ -n "$APP_BUILT" ]; then
    REQ="$(node -e "import('$REPO_ROOT/apps/web/dist/keep-watch.js').then((m) => process.stdout.write(m.HELPER_REQUIREMENT))")"
    codesign --verify --strict -R="$REQ" "$APP_BUILT/Contents/Resources/keep-watch-helper/ai.northkeep.keepwatch-helper"
    echo "==> Keep Watch helper passes its install requirement"
  fi
fi

if [ "$(uname -s)" = "Darwin" ] && [ -n "${APPLE_SIGNING_IDENTITY:-}" ] && { [ -n "${APPLE_PASSWORD:-}" ] || [ -n "${APPLE_API_KEY:-}" ]; }; then
  APP_OUT="$(ls -d "$REPO_ROOT/apps/desktop/src-tauri/target/release/bundle/macos/"*.app 2>/dev/null | head -1)"

  DMG_DIR="$REPO_ROOT/apps/desktop/src-tauri/target/release/bundle/dmg"
  TAURI_CONF="$REPO_ROOT/apps/desktop/src-tauri/tauri.conf.json"
  VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$TAURI_CONF" | head -1)"
  all_dmgs=("$DMG_DIR/"*.dmg)
  if [ ! -e "${all_dmgs[0]}" ]; then
    DMG_OUT=""
  elif [ -n "$VERSION" ]; then
    dmg_matches=("$DMG_DIR/"*_"${VERSION}"_*.dmg)
    if [ ! -e "${dmg_matches[0]}" ]; then
      echo "build: FATAL: DMGs exist in $DMG_DIR but none match version ${VERSION}." >&2
      echo "  A stale DMG is present and the current release DMG is missing; refusing to guess." >&2
      exit 1
    fi
    if [ "${#dmg_matches[@]}" -gt 1 ]; then
      echo "build: FATAL: ${#dmg_matches[@]} DMGs match version ${VERSION}; refusing to guess:" >&2
      printf '    %s\n' "${dmg_matches[@]}" >&2
      exit 1
    fi
    DMG_OUT="${dmg_matches[0]}"
  else
    echo "build: WARNING: could not read version from tauri.conf.json; using newest DMG by mtime." >&2
    DMG_OUT="$(ls -t "$DMG_DIR/"*.dmg 2>/dev/null | head -1)"
  fi

  if [ -n "$APP_OUT" ]; then
    echo "==> stapling $(basename "$APP_OUT")"
    xcrun stapler staple "$APP_OUT"
  fi

  if [ -n "$DMG_OUT" ] && [ -n "$APP_OUT" ]; then
    echo "==> rebuilding the DMG around the stapled app"
    STAGING="$(mktemp -d)"
    cp -R "$APP_OUT" "$STAGING/"
    ln -s /Applications "$STAGING/Applications"
    rm -f "$DMG_OUT"
    hdiutil create -volname "NorthKeep" -srcfolder "$STAGING" -ov -format UDZO "$DMG_OUT" >/dev/null
    rm -rf "$STAGING"
    codesign --force --sign "$APPLE_SIGNING_IDENTITY" --timestamp "$DMG_OUT"
    echo "==> notarizing the DMG"
    if [ -n "${APPLE_API_KEY:-}" ] && [ -n "${APPLE_API_ISSUER:-}" ]; then
      # notarytool: --key wants the .p8 FILE PATH, --key-id wants the key id.
      # (Matches the README's APPLE_API_KEY_PATH/APPLE_API_KEY convention.) No
      # app-specific password on argv here — the key FILE is the credential, so
      # this is the preferred path; set APPLE_API_KEY_PATH/KEY/ISSUER in .env.local.
      xcrun notarytool submit "$DMG_OUT" --key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY" --issuer "$APPLE_API_ISSUER" --wait
    else
      # Do NOT pass --password to the submit call: with --wait it runs for
      # minutes, and an app-specific password on argv is readable by any local
      # process via `ps` for that whole window. Instead stash the credential once
      # in a keychain profile, then submit against the profile with NO secret on
      # the long-running command. store-credentials still puts the password on
      # argv, but only for that one fast call; it writes to the login keychain
      # and overwrites the profile each run, so it stays idempotent.
      NOTARY_PROFILE="northkeep-notary"
      xcrun notarytool store-credentials "$NOTARY_PROFILE" \
        --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" --password "$APPLE_PASSWORD" >/dev/null
      xcrun notarytool submit "$DMG_OUT" --keychain-profile "$NOTARY_PROFILE" --wait
    fi
    xcrun stapler staple "$DMG_OUT"
  fi
fi

echo
echo "Artifacts:"
BUNDLE_ROOT="$REPO_ROOT/apps/desktop/src-tauri/target/release/bundle"
if [ "$(uname -s)" = "Linux" ]; then
  ls "$BUNDLE_ROOT/appimage/"*.AppImage 2>/dev/null || true
  ls "$BUNDLE_ROOT/deb/"*.deb 2>/dev/null || true
else
  ls -d "$BUNDLE_ROOT/macos/"*.app 2>/dev/null || true
  ls "$BUNDLE_ROOT/dmg/"*.dmg 2>/dev/null || true
fi
