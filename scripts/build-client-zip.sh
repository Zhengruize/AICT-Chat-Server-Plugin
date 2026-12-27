#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLIENT_DIR="$ROOT_DIR/client"
DIST_DIR="$ROOT_DIR/dist"
OUT_FILE="$DIST_DIR/aict-chat-relay.zip"

mkdir -p "$DIST_DIR"
rm -f "$OUT_FILE"

cd "$CLIENT_DIR"
zip -q -r "$OUT_FILE" plugin.json main.js ui

echo "built: $OUT_FILE"
unzip -l "$OUT_FILE"
