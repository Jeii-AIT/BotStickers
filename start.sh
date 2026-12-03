#!/usr/bin/env bash
# Instala lo necesario (en Termux) e inicia el bot. Uso: bash start.sh
cd "$(dirname "$0")" || exit 1

case "$(pwd -P)" in
  /storage/*|/sdcard/*|/mnt/*)
    echo "Esta carpeta está en el almacenamiento del teléfono y ahí npm no funciona."
    echo "Muévela a la carpeta de Termux:  mv \"$(pwd -P)\" ~/stickerbot && cd ~/stickerbot && bash start.sh"
    exit 1 ;;
esac

if [ -n "$PREFIX" ] && command -v pkg >/dev/null; then
  NEED=""
  command -v node >/dev/null || NEED="$NEED nodejs-lts"
  command -v ffmpeg >/dev/null || NEED="$NEED ffmpeg"
  if [ -n "$NEED" ]; then
    echo "Instalando:$NEED"
    pkg update -y && pkg install -y $NEED || { echo "No se pudo instalar:$NEED"; exit 1; }
  fi
else
  command -v node >/dev/null || { echo "Falta Node.js 20 o más nuevo."; exit 1; }
  command -v ffmpeg >/dev/null || { echo "Falta ffmpeg."; exit 1; }
fi

if [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  echo "Se necesita Node.js 20 o más nuevo."
  exit 1
fi

ENCODERS=$(ffmpeg -hide_banner -encoders 2>/dev/null)
echo "$ENCODERS" | grep -q libwebp || echo "AVISO: ffmpeg no tiene libwebp; los stickers no van a funcionar."
echo "$ENCODERS" | grep -q libopus || echo "AVISO: ffmpeg no tiene libopus; los stickers saldrán sin sonido."

if [ ! -d node_modules/@whiskeysockets/baileys ]; then
  echo "Instalando dependencias (tarda unos minutos la primera vez)..."
  if [ -f package-lock.json ]; then
    npm ci --omit=dev --no-audit --no-fund
  else
    npm install --omit=dev --no-audit --no-fund
  fi || { echo "No se pudieron instalar las dependencias. Revisa tu internet."; exit 1; }
fi

# Evita que Android duerma Termux mientras el bot está encendido.
command -v termux-wake-lock >/dev/null && termux-wake-lock

while true; do
  node index.js
  CODE=$?
  # 2 = WhatsApp cerró la sesión; 130 = Ctrl+C
  if [ "$CODE" -eq 2 ] || [ "$CODE" -eq 130 ]; then break; fi
  echo "El bot se cerró. Reiniciando en 5 s (Ctrl+C para salir)."
  sleep 5 || break
done

command -v termux-wake-unlock >/dev/null && termux-wake-unlock
