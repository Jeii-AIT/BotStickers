#!/usr/bin/env bash
# Baja la última versión del bot desde GitHub, sin preguntar, y lo inicia.
# Uso: bash actualizar.sh   (con el bot apagado)
# No toca la sesión (auth/) ni los ajustes (config.json).
cd "$(dirname "$0")" || exit 1

if [ ! -d .git ]; then
  echo "Esta carpeta no viene de GitHub (se instaló con el zip)."
  echo "Sigue los pasos de \"Pasar del zip a GitHub\" del README."
  exit 1
fi
command -v git >/dev/null || { echo "Falta git. Instálalo con: pkg install -y git"; exit 1; }

STICKERBOT_UPDATE=si exec bash start.sh
