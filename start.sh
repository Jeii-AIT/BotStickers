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

# Revisa en GitHub si hay una versión nueva. STICKERBOT_UPDATE decide qué hacer:
#   (vacío) pregunta   |   si = actualiza sin preguntar   |   no = no revisa
check_update() {
  [ "$STICKERBOT_UPDATE" = "no" ] && return
  [ -d .git ] && command -v git >/dev/null || return

  echo "Buscando actualizaciones..."
  local fetch="git fetch -q origin"
  command -v timeout >/dev/null && fetch="timeout 10 $fetch"
  if ! GIT_TERMINAL_PROMPT=0 $fetch 2>/dev/null </dev/null; then
    echo "No se pudo revisar (sin internet o GitHub no responde). Sigo con la versión actual."
    return
  fi

  local behind
  behind=$(git rev-list --count 'HEAD..@{u}' 2>/dev/null)
  if [ "${behind:-0}" -eq 0 ]; then
    echo "El bot está actualizado."
    return
  fi

  echo ""
  echo "Hay una versión nueva del bot ($behind cambios):"
  git log --format='  - %s' -n 10 'HEAD..@{u}'

  if [ "$STICKERBOT_UPDATE" != "si" ]; then
    # Sin teclado (o si nadie contesta en 20 s) no se actualiza, para no dejar el bot esperando.
    [ -t 0 ] || { echo "Para instalarla: bash actualizar.sh"; return; }
    local answer=""
    printf "¿Actualizar ahora? Escribe s o n (en 20 s sigue sin actualizar): "
    read -r -t 20 answer || echo ""
    case "$answer" in
      s|S|si|Si|SI|sí|Sí|SÍ) ;;
      *) echo "No se actualizó. Para hacerlo después: bash actualizar.sh"; return ;;
    esac
  fi

  local before
  before=$(git rev-parse HEAD)
  if ! git pull --ff-only -q; then
    echo "No se pudo actualizar. Si cambiaste archivos del bot a mano, deshaz esos cambios."
    return
  fi
  # Si cambiaron las dependencias, se reinstalan con las versiones exactas.
  if ! git diff --quiet "$before" HEAD -- package.json package-lock.json; then
    echo "Instalando dependencias nuevas..."
    npm ci --omit=dev --no-audit --no-fund || echo "No se pudieron instalar las dependencias. Revisa tu internet."
  fi
  echo "Bot actualizado."
  # Este mismo archivo pudo cambiar: se vuelve a abrir ya actualizado.
  STICKERBOT_UPDATE=no exec bash start.sh
}

# Lo mismo, pero sin detener el arranque: el bot enciende ya, la revisión corre
# aparte y solo avisa si encuentra una versión nueva.
notify_update() {
  [ -d .git ] && command -v git >/dev/null || return
  (
    fetch="git fetch -q origin"
    command -v timeout >/dev/null && fetch="timeout 20 $fetch"
    GIT_TERMINAL_PROMPT=0 $fetch 2>/dev/null || exit 0
    behind=$(git rev-list --count 'HEAD..@{u}' 2>/dev/null)
    [ "${behind:-0}" -gt 0 ] || exit 0
    echo ""
    echo "Hay una versión nueva del bot ($behind cambios):"
    git log --format='  - %s' -n 10 'HEAD..@{u}'
    echo "Para instalarla: Ctrl+C y luego  bash actualizar.sh"
    echo ""
  ) </dev/null &
}

# Solo se espera a la revisión cuando se pidió actualizar o el bot aún no está vinculado.
case "$STICKERBOT_UPDATE" in
  no) ;;
  si) check_update ;;
  *) if [ -f auth/creds.json ]; then notify_update; else check_update; fi ;;
esac

NODE_MAJOR=$(node -v 2>/dev/null | sed 's/^v//; s/\..*//')
if [ "${NODE_MAJOR:-0}" -lt 20 ]; then
  echo "Se necesita Node.js 20 o más nuevo."
  exit 1
fi

# La revisión de ffmpeg tampoco detiene el arranque.
(
  ENCODERS=$(ffmpeg -hide_banner -encoders 2>/dev/null)
  echo "$ENCODERS" | grep -q libwebp || echo "AVISO: ffmpeg no tiene libwebp; los stickers no van a funcionar."
  echo "$ENCODERS" | grep -q libopus || echo "AVISO: ffmpeg no tiene libopus; los stickers saldrán sin sonido."
) </dev/null &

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
