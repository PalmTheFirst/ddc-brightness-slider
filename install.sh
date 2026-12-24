#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UUID="ddc-brightness-slider@palm"
DOMAIN="ddc-brightness-slider"
SCHEMA_FILE="$SCRIPT_DIR/schemas/org.gnome.shell.extensions.ddc-brightness-slider.gschema.xml"
DIST_DIR="$SCRIPT_DIR/dist"
BUNDLE_ZIP="$DIST_DIR/${UUID}.shell-extension.zip"

cd "$SCRIPT_DIR"

echo "==> Compiling GSettings schema..."
glib-compile-schemas "$SCRIPT_DIR/schemas"

echo "==> Compiling translations..."
mkdir -p "$SCRIPT_DIR/locale/nl/LC_MESSAGES"
msgfmt -o "$SCRIPT_DIR/locale/nl/LC_MESSAGES/${DOMAIN}.mo" "$SCRIPT_DIR/po/nl.po"

echo "==> Packing extension bundle..."
mkdir -p "$DIST_DIR"
gnome-extensions pack "$SCRIPT_DIR" \
    --extra-source=ddcController.js \
    --extra-source=ddc_fast_writer.py \
    --schema="$SCHEMA_FILE" \
    --podir="$SCRIPT_DIR/po" \
    --gettext-domain="$DOMAIN" \
    --out-dir="$DIST_DIR" \
    --force

echo "==> Bundle created: $BUNDLE_ZIP"

if [[ "${1:-}" == "--pack-only" ]]; then
    exit 0
fi

echo "==> Installing extension..."
gnome-extensions install --force "$BUNDLE_ZIP"

echo ""
echo "Done! To enable the extension:"
echo "  1. On Wayland, log out and log back in once so GNOME Shell discovers the new extension"
echo "  2. Enable it with:"
echo "     gnome-extensions enable $UUID"
echo "     (or via the GNOME Extensions / Extension Manager app)"
