#!/usr/bin/env bash
set -euo pipefail

NODE_VERSION="24.14.0"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CACHE_DIR="$REPO_ROOT/apps/desktop/.node-cache"
BIN_DIR="$REPO_ROOT/apps/desktop/src-tauri/binaries"

# The staged filename must carry the triple Tauri expects for externalBin.
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64)
    NODE_PLATFORM="darwin-arm64"
    TARGET_TRIPLE="aarch64-apple-darwin"
    ;;
  Linux-x86_64)
    NODE_PLATFORM="linux-x64"
    TARGET_TRIPLE="x86_64-unknown-linux-gnu"
    ;;
  *)
    echo "fetch-node: unsupported build host $(uname -s)/$(uname -m)" >&2
    echo "  Supported: Darwin/arm64 and Linux/x86_64." >&2
    exit 1
    ;;
esac

DIST_NAME="node-v${NODE_VERSION}-${NODE_PLATFORM}"
TARBALL="${DIST_NAME}.tar.gz"
BASE_URL="https://nodejs.org/dist/v${NODE_VERSION}"
SHASUMS="SHASUMS256-v${NODE_VERSION}.txt"
DEST="$BIN_DIR/northkeep-server-${TARGET_TRIPLE}"

mkdir -p "$CACHE_DIR" "$BIN_DIR"
cd "$CACHE_DIR"

if [ ! -f "$SHASUMS" ]; then
  echo "fetch-node: downloading SHASUMS256.txt for v${NODE_VERSION}"
  curl -fsSL -o "$SHASUMS.tmp" "$BASE_URL/SHASUMS256.txt"
  mv "$SHASUMS.tmp" "$SHASUMS"
fi

if [ ! -f "$TARBALL" ]; then
  echo "fetch-node: downloading $TARBALL from nodejs.org (build-time only; nothing downloads at runtime)"
  curl -fSL -o "$TARBALL.tmp" "$BASE_URL/$TARBALL"
  mv "$TARBALL.tmp" "$TARBALL"
else
  echo "fetch-node: using cached $TARBALL"
fi

expected_line="$(grep " ${TARBALL}\$" "$SHASUMS" || true)"
if [ -z "$expected_line" ]; then
  echo "fetch-node: FATAL: ${TARBALL} is not listed in ${SHASUMS}" >&2
  exit 1
fi
if command -v sha256sum >/dev/null 2>&1; then
  printf '%s\n' "$expected_line" | sha256sum -c - >/dev/null
else
  printf '%s\n' "$expected_line" | shasum -a 256 -c - >/dev/null
fi
echo "fetch-node: SHA-256 verified against SHASUMS256.txt"

# CROSS-CHECK these against the authoritative list at
# https://github.com/nodejs/node#release-keys and add fingerprints on key
# rotation — verification fails closed if the actual signer isn't listed.
NODE_RELEASE_KEYS=(
  "4ED778F539E3634C779C87C6D7062848A1AB005C"
  "141F07595B7B3FFE74309A937405533BE57C7D57"
  "74F12602B6F1C4E913FAA37AD3A89613643B6201"
  "8FCCA13FEF1D0C2E91008E09770F7A9A5AE15600"
  "C4F0DFFF4E8C1A8236409D08E73BC641CC11F4C8"
  "890C08DB8579162FEE0DF9DB8BEAB4DFCF555EF4"
  "C82FA3AE1CBEDC6BE46B9360C43CEC45C17AB93C"
  "108F52B48DB57BB0CC439B2997B01419BD92F80A"
  "A363A499291CBBC940DD62E41F10027AF002F8B0"
  "C0D6248439F1D5604AAFFB4021D900FFDB233756"
  "1C050899334244A8AF75E53792EF661D867B9DFA"
)

REQUIRE_GPG=0
if [ -n "${APPLE_SIGNING_IDENTITY:-}" ] || [ "${NORTHKEEP_REQUIRE_GPG:-0}" = "1" ]; then
  REQUIRE_GPG=1
fi

if ! command -v gpg >/dev/null 2>&1; then
  if [ "$REQUIRE_GPG" = "1" ]; then
    echo "fetch-node: FATAL — this is a release build but gpg is not installed." >&2
    if [ "$(uname -s)" = "Darwin" ]; then
      echo "  Install it so the Node signature can be verified: brew install gnupg" >&2
    else
      echo "  Install it so the Node signature can be verified: apt install gnupg" >&2
    fi
    exit 1
  fi
  echo "fetch-node: WARNING — gpg not installed; relying on SHA-256 ONLY (no signature check)." >&2
  if [ "$(uname -s)" = "Darwin" ]; then
    echo "  For a distributable build run: brew install gnupg   (then rebuild)." >&2
  else
    echo "  For a distributable build run: apt install gnupg   (then rebuild)." >&2
  fi
else
  if [ ! -f "$SHASUMS.sig" ]; then
    curl -fsSL -o "$SHASUMS.sig.tmp" "$BASE_URL/SHASUMS256.txt.sig"
    mv "$SHASUMS.sig.tmp" "$SHASUMS.sig"
  fi
  GNUPGHOME="$(mktemp -d)"; export GNUPGHOME
  chmod 700 "$GNUPGHOME"
  trap 'rm -rf "$GNUPGHOME"' EXIT
  gpg_err="$(mktemp)"
  echo "fetch-node: importing pinned Node.js release keys into a fresh keyring"
  # ONE KEY AT A TIME, best-effort. Asking for all 11 fingerprints in a single
  # --recv-keys call fails as a unit (measured: exit 2, ZERO keys imported) if
  # any one of them can't be served, which would fail every signed build. Note
  # keys.openpgp.org serves keys with no user ID and gpg then refuses to import
  # them, so in practice the second keyserver does the work; the fallback chain
  # is per key rather than per batch for the same reason.
  imported=0
  for _nk_key in "${NODE_RELEASE_KEYS[@]}"; do
    if gpg --batch --keyserver hkps://keys.openpgp.org --recv-keys "$_nk_key" >/dev/null 2>&1 \
       || gpg --batch --keyserver hkps://keyserver.ubuntu.com --recv-keys "$_nk_key" >/dev/null 2>&1; then
      imported=$((imported + 1))
    fi
  done
  echo "fetch-node: imported $imported/${#NODE_RELEASE_KEYS[@]} pinned release keys"
  if [ "$imported" -gt 0 ]; then
    if gpg --batch --verify "$SHASUMS.sig" "$SHASUMS" 2>"$gpg_err"; then
      signer="$(grep -oiE 'key [0-9A-F]+' "$gpg_err" | head -1)"
      echo "fetch-node: GPG signature verified: SHASUMS256.txt signed by a pinned Node.js release ${signer:-key}"
    else
      echo "fetch-node: FATAL: GPG verification of SHASUMS256.txt FAILED." >&2
      echo "  The signer is not in NODE_RELEASE_KEYS (likely a newer Node release" >&2
      echo "  key), or the file was tampered with. gpg said:" >&2
      sed 's/^/    /' "$gpg_err" >&2
      echo "  Cross-check the signer at https://github.com/nodejs/node#release-keys" >&2
      echo "  and add its fingerprint to fetch-node.sh, then rebuild." >&2
      rm -f "$gpg_err"
      exit 1
    fi
  else
    rm -f "$gpg_err"
    if [ "$REQUIRE_GPG" = "1" ]; then
      echo "fetch-node: FATAL: release build but could not fetch the pinned Node.js" >&2
      echo "  release keys from any keyserver (no network?). Cannot verify the signature." >&2
      exit 1
    fi
    echo "fetch-node: WARNING: could not fetch the pinned release keys; relying on SHA-256 ONLY." >&2
    echo "  Connect to a network for a distributable build, then rebuild." >&2
  fi
fi

tar -xzf "$TARBALL" -O "${DIST_NAME}/bin/node" > "$DEST.tmp"
chmod 755 "$DEST.tmp"
mv "$DEST.tmp" "$DEST"

"$DEST" --version >/dev/null
echo "fetch-node: staged $DEST ($("$DEST" --version))"
