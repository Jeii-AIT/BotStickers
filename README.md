# stickerbot

Bot personal de WhatsApp para Termux. Convierte videos en stickers con sonido.

## Qué hace

| Cómo | Resultado |
| --- | --- |
| Le mandas un video al bot desde tu número personal, sin escribir nada | Sticker con sonido |
| `#s+a` junto a un video, o respondiendo a uno | Sticker con sonido |
| `#s` junto a una foto o video, o respondiendo a uno | Sticker sin sonido |
| `#s-name "paquete" "autor"` respondiendo a un sticker | El mismo sticker con otro nombre de paquete y autor |
| `#ayuda` | Lista de comandos |

Solo obedece al dueño (tu número personal) y al propio número del bot. Los
demás no reciben respuesta hasta que lo abras con los comandos del dueño.

### Comandos del dueño

Al dueño el bot le funciona siempre, en cualquier chat.

| Comando | Qué hace |
| --- | --- |
| `#privado on` / `#privado off` | Deja que otras personas usen el bot en chats privados |
| `#grupos on` / `#grupos off` | Deja que otras personas usen el bot en grupos |
| `#listagrupos` | Muestra los grupos donde está el bot |
| `#permitir <número>` | Hace que en grupos solo funcione en los que permitas |
| `#quitar <número>` | Quita un grupo de los permitidos |

El número es el de `#listagrupos`. Dentro de un grupo, `#permitir` y `#quitar`
valen sin número. Si no hay grupos permitidos y `#grupos` está en `on`, el bot
funciona en todos.

Si el video no tiene audio, manda un sticker normal. Si WhatsApp rechaza el
sticker con sonido, manda el sticker y el audio como nota de voz.

## Instalar en Termux

1. Instala Termux desde [F-Droid](https://f-droid.org/packages/com.termux/).
2. En Termux:

   ```bash
   pkg update -y && pkg install -y git && git clone https://github.com/Jeii-AIT/BotStickers ~/stickerbot && cd ~/stickerbot && bash start.sh
   ```

3. Elige cómo vincular: `1` con código o `2` con QR. Con código, escribe el
   número del bot y pon el código en ese WhatsApp, en **Dispositivos
   vinculados > Vincular un dispositivo > Vincular con el número de teléfono**.
4. Escribe tu número personal: será el dueño.

Para volver a iniciarlo: `cd ~/stickerbot && bash start.sh`. No pide vincular
otra vez. Para apagarlo: `Ctrl` + `C`.

## Actualizar

Cada vez que inicias el bot con `bash start.sh`, revisa en GitHub si hay una
versión nueva (tarda como mucho 10 segundos). Si la hay, muestra los cambios y
pregunta si la instalas. Si no contestas en 20 segundos, o no hay internet,
arranca con la versión que ya tienes.

Para actualizar sin que pregunte, con el bot apagado:

```bash
cd ~/stickerbot && bash actualizar.sh
```

Para iniciar sin revisar: `STICKERBOT_UPDATE=no bash start.sh`.

Actualizar reinstala las dependencias si cambiaron y no toca la vinculación
(`auth/`) ni tus ajustes (`config.json`).

### Pasar del zip a GitHub

Si instalaste el bot con el zip, haz esto una sola vez, con el bot apagado.
Conserva la vinculación y los ajustes:

```bash
pkg install -y git && cd ~ && mv stickerbot stickerbot-zip && git clone https://github.com/Jeii-AIT/BotStickers stickerbot && cp -r stickerbot-zip/auth stickerbot-zip/config.json stickerbot/ ; mv stickerbot-zip/node_modules stickerbot/ ; cd stickerbot && bash start.sh
```

Cuando compruebes que funciona, borra la carpeta vieja: `rm -rf ~/stickerbot-zip`.

## Ajustes

Están en `config.json`, que se crea la primera vez. Reinicia el bot después de
cambiarlo.

| Ajuste | Qué es | Valor inicial |
| --- | --- | --- |
| `owner` | Tu número personal, solo dígitos con código de país | el que escribiste |
| `private` | Lo que cambia `#privado` | `false` |
| `groups` | Lo que cambia `#grupos` | `false` |
| `allowedGroups` | Lo que cambian `#permitir` y `#quitar` | vacío |
| `packName` | Nombre del paquete que muestra el sticker | `Mis stickers` |
| `author` | Autor del sticker; vacío usa el nombre de quien lo pide | vacío |
| `maxSeconds` | Segundos del video que se usan | `10` |

## Cosas a saber

- Usa un número secundario para el bot. WhatsApp no permite bots en cuentas
  normales y puede bloquear el número.
- El sonido solo se oye en los WhatsApp que ya tienen los stickers con sonido.
  En los demás se ve el sticker sin sonido.
- La carpeta `auth` es la sesión de WhatsApp del bot. No la compartas.
- Para desvincular: en el WhatsApp del bot, Dispositivos vinculados > toca el
  dispositivo > Cerrar sesión.
- En Android, pon Termux en Ajustes > Apps > Termux > Batería > Sin
  restricciones, o el sistema lo apagará.

## Probar sin WhatsApp

```bash
npm install && npm test
```

Comprueba la conversión con ffmpeg, el formato del sticker con sonido y todos
los comandos contra un WhatsApp simulado.

Créditos y licencia de terceros en [NOTICE.md](NOTICE.md).
