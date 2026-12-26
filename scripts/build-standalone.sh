#!/bin/sh
# scripts/build-standalone.sh — build the self-contained `polaris` executable.
#
# Usage: scripts/build-standalone.sh [target...]
#   targets: darwin-arm64 darwin-x64 linux-x64 (default: all three)
#
# Writes dist/polaris-<target>. The binary embeds the bun runtime and every
# component (CLI, daemon, MCP server, hooks), so the user's machine needs no
# bun, node, npx or jq. The package.json version is baked in at build time.
set -eu

cd "$(dirname "$0")/.."
BUN="${BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")}"
VERSION=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)
[ -n "$VERSION" ] || { echo "could not read version from package.json" >&2; exit 1; }

TARGETS="${*:-darwin-arm64 darwin-x64 linux-x64}"
mkdir -p dist
for TARGET in $TARGETS; do
  case "$TARGET" in
    darwin-arm64|darwin-x64|linux-x64) ;;
    *) echo "unknown target: $TARGET (expected darwin-arm64, darwin-x64 or linux-x64)" >&2; exit 1 ;;
  esac
  echo "Building dist/polaris-$TARGET (v$VERSION)..."
  "$BUN" build --compile --minify \
    --target "bun-$TARGET" \
    --define "__POLARIS_VERSION__=\"$VERSION\"" \
    src/standalone.ts --outfile "dist/polaris-$TARGET"
done
