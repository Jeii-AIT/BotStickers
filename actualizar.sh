#!/usr/bin/env bash
# Baja la última versión del bot desde GitHub y lo inicia.
# Uso: bash actualizar.sh   (con el bot apagado)
# No toca la sesión (auth/) ni los ajustes (config.json).
cd "$(dirname "$0")" || exit 1

if [ ! -d .git ]; then
  echo "Esta carpeta no viene de GitHub (se instaló con el zip)."
  echo "Sigue los pasos de \"Pasar del zip a GitHub\" del README."
  exit 1
fi
command -v git >/dev/null || { echo "Falta git. Instálalo con: pkg install -y git"; exit 1; }

BEFORE=$(git rev-parse HEAD)
if ! git pull --ff-only; then
  echo "No se pudo actualizar. Revisa tu internet, o si cambiaste archivos del bot a mano."
  exit 1
fi

if [ "$BEFORE" = "$(git rev-parse HEAD)" ]; then
  echo "El bot ya estaba actualizado."
else
  echo "Cambios:"
  git log --format='  - %s' "$BEFORE..HEAD"
  # Si cambiaron las dependencias, se reinstalan con las versiones exactas.
  if ! git diff --quiet "$BEFORE" HEAD -- package.json package-lock.json; then
    echo "Instalando dependencias nuevas..."
    npm ci --omit=dev --no-audit --no-fund || { echo "No se pudieron instalar las dependencias."; exit 1; }
  fi
fi

exec bash start.sh
