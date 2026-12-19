#!/usr/bin/env bash
# Installe la commande « tk » dans le PATH (lien vers <dossier>/bin/tk.mjs).
# Usage : bash scripts/install-tk.sh [dossier_bin]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="$ROOT/bin/tk.mjs"
if [ ! -f "$TARGET" ]; then
  echo "Fichier introuvable : $TARGET" >&2
  exit 1
fi
chmod +x "$TARGET"

PREFIX="${1:-/usr/local/bin}"
if [ ! -d "$PREFIX" ] || [ ! -w "$PREFIX" ]; then
  PREFIX="$HOME/.local/bin"
  mkdir -p "$PREFIX"
fi
LINK="$PREFIX/tk"
ln -sfn "$TARGET" "$LINK"
echo "Commande tk installée : $LINK -> $TARGET"
case ":$PATH:" in
  *":$PREFIX:"*) ;;
  *) echo "Ajoute $PREFIX au PATH : export PATH=\"$PREFIX:\$PATH\"" ;;
esac
