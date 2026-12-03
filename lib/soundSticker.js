// Stickers con sonido.
//
// WhatsApp los manda como un StickerMessage normal que lleva dentro un
// AudioMessage (campo 26), todo envuelto en Message.audioStickerMessage
// (campo 134). Baileys 7.0.0-rc14 todavía no conoce esos campos, así que aquí
// se añaden a su codificador en memoria, sin tocar node_modules.
//
// Técnica tomada de https://github.com/opgbl/botstickers (MIT). Ver NOTICE.md.

const F_MESSAGE_AUDIO_STICKER = 134; // Message.audioStickerMessage (FutureProofMessage)
const F_FUTURE_PROOF_MESSAGE = 1; // FutureProofMessage.message
const F_MESSAGE_STICKER = 26; // Message.stickerMessage
const F_STICKER_PREMIUM = 24; // StickerMessage.premium
const F_STICKER_AUDIO = 26; // StickerMessage.audioMessage
const F_AUDIO_CONTEXT_INFO = 17; // AudioMessage.contextInfo
const F_CONTEXT_MEDIA_DOMAIN_INFO = 74; // ContextInfo.mediaDomainInfo
const MEDIA_KEY_DOMAIN_E2EE_CHAT = 1;

const WIRE_VARINT = 0;
const WIRE_BYTES = 2;
const tag = (field, wire) => field * 8 + wire;

const hasOwn = (obj, key) =>
  obj != null && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] != null;

let patched = false;

/** Enseña al codificador de Baileys los campos del sticker con sonido. */
export function patchProto(proto) {
  if (patched) return;
  patched = true;

  const { Message } = proto;
  const { StickerMessage, AudioMessage, FutureProofMessage } = Message;

  // Si una versión futura de Baileys ya trae los campos, no se toca nada.
  if (!('audioMessage' in StickerMessage.prototype)) {
    const encodeSticker = StickerMessage.encode.bind(StickerMessage);
    StickerMessage.encode = function encode(msg, writer) {
      writer = encodeSticker(msg, writer);
      if (hasOwn(msg, 'premium')) {
        writer.uint32(tag(F_STICKER_PREMIUM, WIRE_VARINT)).int32(msg.premium);
      }
      if (hasOwn(msg, 'audioMessage')) {
        const audio = msg.audioMessage;
        AudioMessage.encode(audio, writer.uint32(tag(F_STICKER_AUDIO, WIRE_BYTES)).fork());
        // El audio va con su clave marcada como "media de chat cifrado".
        if (audio.mediaKey && !hasOwn(audio, 'contextInfo')) {
          writer
            .uint32(tag(F_AUDIO_CONTEXT_INFO, WIRE_BYTES)).fork()
            .uint32(tag(F_CONTEXT_MEDIA_DOMAIN_INFO, WIRE_BYTES)).fork()
            .uint32(tag(1, WIRE_VARINT)).int32(MEDIA_KEY_DOMAIN_E2EE_CHAT)
            .uint32(tag(2, WIRE_BYTES)).bytes(audio.mediaKey)
            .ldelim()
            .ldelim();
        }
        writer.ldelim();
      }
      return writer;
    };
  }

  if (!('audioStickerMessage' in Message.prototype)) {
    const encodeMessage = Message.encode.bind(Message);
    Message.encode = function encode(msg, writer) {
      writer = encodeMessage(msg, writer);
      if (hasOwn(msg, 'audioStickerMessage')) {
        FutureProofMessage.encode(
          msg.audioStickerMessage,
          writer.uint32(tag(F_MESSAGE_AUDIO_STICKER, WIRE_BYTES)).fork(),
        ).ldelim();
      }
      return writer;
    };
  }
}

function readVarint(buf, pos) {
  let value = 0;
  let mult = 1;
  for (let i = 0; i < 10; i++) {
    if (pos >= buf.length) throw new RangeError('varint truncado');
    const byte = buf[pos++];
    value += (byte & 0x7f) * mult;
    if (byte < 0x80) return [value, pos];
    mult *= 128;
  }
  throw new RangeError('varint demasiado largo');
}

/** Devuelve los bytes del primer campo `field` (tipo bytes) de un protobuf, o null. */
export function findBytesField(buf, field) {
  let pos = 0;
  while (pos < buf.length) {
    let key;
    [key, pos] = readVarint(buf, pos);
    const wire = key & 7;
    if (wire === 0) [, pos] = readVarint(buf, pos);
    else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else if (wire === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      if (pos + len > buf.length) throw new RangeError('campo truncado');
      if (Math.floor(key / 8) === field) return buf.subarray(pos, pos + len);
      pos += len;
    } else return null;
  }
  return null;
}

/**
 * Comprueba que, tras patchProto, un sticker con audio se codifica con la
 * estructura esperada. Si Baileys cambia por dentro, esto lo detecta.
 */
export function selfTest(proto) {
  try {
    patchProto(proto);
    const stickerMessage = { url: 'sticker', audioMessage: { url: 'audio', seconds: 3 } };
    const bytes = proto.Message.encode({ audioStickerMessage: { message: { stickerMessage } } }).finish();
    const wrapper = findBytesField(bytes, F_MESSAGE_AUDIO_STICKER);
    const inner = wrapper && findBytesField(wrapper, F_FUTURE_PROOF_MESSAGE);
    const sticker = inner && findBytesField(inner, F_MESSAGE_STICKER);
    const audio = sticker && findBytesField(sticker, F_STICKER_AUDIO);
    return !!audio && proto.Message.AudioMessage.decode(audio).seconds === 3;
  } catch {
    return false;
  }
}

function isAnimatedWebp(buf) {
  return buf.length > 16 && buf.toString('ascii', 8, 12) === 'WEBP' && buf.indexOf('ANIM', 12, 'ascii') !== -1;
}

/**
 * Envía un sticker (webp) con su audio (ogg/opus).
 * @param baileys módulo de Baileys ya importado
 */
export async function sendSoundSticker(baileys, sock, jid, { sticker, audio, seconds, waveform }, { quoted } = {}) {
  const { generateWAMessageContent, generateWAMessageFromContent, prepareWAMessageMedia } = baileys;
  const upload = sock.waUploadToServer;

  const [stickerContent, { audioMessage }] = await Promise.all([
    generateWAMessageContent({ sticker }, { upload }),
    prepareWAMessageMedia({ audio, mimetype: 'audio/ogg; codecs=opus' }, { upload }),
  ]);
  if (seconds) audioMessage.seconds = Math.round(seconds);
  if (waveform) audioMessage.waveform = waveform;

  const built = generateWAMessageFromContent(jid, stickerContent, { userJid: sock.user?.id, quoted });
  const { stickerMessage, messageContextInfo } = built.message;
  stickerMessage.audioMessage = audioMessage;
  stickerMessage.isAnimated = isAnimatedWebp(sticker);
  stickerMessage.stickerSentTs = Date.now();
  stickerMessage.isAvatar = false;
  stickerMessage.isAiSticker = false;
  stickerMessage.isLottie = false;
  stickerMessage.premium = 0;

  // stickerMessage va en el prototipo a propósito: Baileys lo ve y etiqueta el
  // envío como sticker, pero el codificador solo escribe propiedades propias,
  // así que por la red sale únicamente el campo 134.
  const content = Object.create({ stickerMessage });
  content.audioStickerMessage = { message: { stickerMessage } };
  if (messageContextInfo) content.messageContextInfo = messageContextInfo;

  await sock.relayMessage(jid, content, { messageId: built.key.id });
  return built;
}
