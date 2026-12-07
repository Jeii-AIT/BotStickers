// Prueba la lógica del bot con un WhatsApp simulado: quién puede usarlo, qué
// responde cada comando y qué bytes saldrían por la red en un sticker con sonido.
// Usa las funciones reales de Baileys y ffmpeg; solo la red es de mentira.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as baileys from '@whiskeysockets/baileys';
import { createBot } from '../lib/bot.js';
import { imageToWebp } from '../lib/convert.js';
import { findBytesField, patchProto, selfTest } from '../lib/soundSticker.js';

const { proto } = baileys;
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const ff = (...args) => execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);

const BOT = '50200000000';
const OWNER = '50499999999';
const OWNER_JID = `${OWNER}@s.whatsapp.net`;
const OWNER_LID = '777123@lid';
const STRANGER_JID = '50377777777@s.whatsapp.net';
const GROUP_A = '120363000000000001@g.us'; // "Alfa"
const GROUP_Z = '120363000000000002@g.us'; // "Zeta"

let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'OK   ' : 'FALLO'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failed++;
}

// ------------------------------------------------------------ archivos de prueba

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickerbot-bottest-'));
const file = (name) => path.join(dir, name);
ff('-f', 'lavfi', '-i', 'testsrc2=size=320x568:rate=24:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-f', 'mp4', file('video.mp4'));
ff('-i', file('video.mp4'), '-an', '-c:v', 'copy', file('mute.mp4'));
ff('-f', 'lavfi', '-i', 'testsrc2=size=640x360', '-frames:v', '1', file('foto.png'));
const VIDEO = fs.readFileSync(file('video.mp4'));
const MUTE = fs.readFileSync(file('mute.mp4'));
const PHOTO = fs.readFileSync(file('foto.png'));
const STICKER = await imageToWebp(file('foto.png'), dir);

// ------------------------------------------------------------- WhatsApp simulado

patchProto(proto);
const soundSupported = selfTest(proto);

function setup({ config: overrides = {}, sound = soundSupported, relayFails = false } = {}) {
  const config = { owner: OWNER, private: false, groups: false, allowedGroups: [], packName: 'Pack', author: '', maxSeconds: 10, ...overrides };
  const sent = [];
  const relayed = [];
  let saves = 0;
  const sock = {
    user: { id: `${BOT}:7@s.whatsapp.net`, lid: '11111:7@lid' },
    sendMessage: async (jid, content, options) => {
      sent.push({ jid, content, options });
      return { key: { id: `SENT${sent.length}` } };
    },
    relayMessage: async (jid, content, options) => {
      if (relayFails) throw new Error('rechazado');
      relayed.push({ jid, content, options });
      return options.messageId;
    },
    waUploadToServer: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/prueba', directPath: '/prueba' }),
    groupFetchAllParticipating: async () => ({
      [GROUP_Z]: { id: GROUP_Z, subject: 'Zeta' },
      [GROUP_A]: { id: GROUP_A, subject: 'Alfa' },
    }),
    signalRepository: {
      lidMapping: { getPNForLID: async (lid) => (lid === OWNER_LID ? OWNER_JID : null) },
    },
  };
  const bot = createBot({
    baileys,
    config,
    saveConfig: () => saves++,
    log: () => {},
    soundSupported: sound,
    downloadContent: async (node) => (async function* () { yield node.bytes; })(),
  });
  bot.setSock(sock);
  const reactions = () => sent.filter((s) => s.content.react).map((s) => s.content.react.text);
  const texts = () => sent.filter((s) => s.content.text).map((s) => s.content.text);
  const stickers = () => sent.filter((s) => s.content.sticker);
  return { bot, config, sent, relayed, reactions, texts, stickers, saves: () => saves };
}

let nextId = 0;
function message(jid, content, { fromMe = false, participant } = {}) {
  return { key: { remoteJid: jid, fromMe, id: `MSG${++nextId}`, participant }, pushName: 'Alguien', message: content };
}
const video = (caption, bytes = VIDEO) => ({ videoMessage: { bytes, seconds: 3, ...(caption ? { caption } : {}) } });
const photo = (caption) => ({ imageMessage: { bytes: PHOTO, ...(caption ? { caption } : {}) } });
const text = (body) => ({ conversation: body });
const replyTo = (body, quotedMessage) => ({ extendedTextMessage: { text: body, contextInfo: { quotedMessage } } });

// ---------------------------------------------------------------------- pruebas

try {
  check('autocomprobación del formato con sonido', soundSupported);

  { // 1. El dueño manda un video sin comando -> sticker con sonido
    const t = setup();
    await t.bot.handleMessage(message(OWNER_JID, video()));
    check('video del dueño sin comando: sale un sticker con sonido', t.relayed.length === 1 && t.stickers().length === 0);
    check('  reacciona ⏳ y luego ✅', t.reactions().join('') === '⏳✅');

    const { content, jid } = t.relayed[0] || {};
    if (content) {
      check('  va al chat del dueño', jid === OWNER_JID);
      check('  Baileys lo reconoce como sticker', !!content.stickerMessage && !Object.hasOwn(content, 'stickerMessage'));
      const bytes = proto.Message.encode(content).finish();
      const inner = findBytesField(findBytesField(bytes, 134) || Buffer.alloc(0), 1);
      const stickerBytes = inner && findBytesField(inner, 26);
      const audioBytes = stickerBytes && findBytesField(stickerBytes, 26);
      check('  por la red solo sale el campo 134', !!inner && findBytesField(bytes, 26) === null);
      const sticker = stickerBytes && proto.Message.StickerMessage.decode(stickerBytes);
      check('  sticker: webp animado, subido y con clave', !!sticker && sticker.mimetype === 'image/webp' && sticker.isAnimated === true && !!sticker.url && sticker.mediaKey?.length === 32);
      check('  sticker: cita el mensaje original', sticker?.contextInfo?.stanzaId === 'MSG1');
      const audio = audioBytes && proto.Message.AudioMessage.decode(audioBytes);
      check('  audio: ogg/opus, subido, con clave y duración', !!audio && audio.mimetype === 'audio/ogg; codecs=opus' && !!audio.url && audio.mediaKey?.length === 32 && audio.seconds === 3, audio ? `${audio.seconds} s` : '');
      check('  audio: forma de onda de 64 barras', audio?.waveform?.length === 64);
      const toOwnDevices = proto.Message.encode({ deviceSentMessage: { destinationJid: jid, message: content } }).finish();
      const dsm = findBytesField(toOwnDevices, 31);
      check('  la copia para tus otros dispositivos también lo lleva', !!dsm && !!findBytesField(findBytesField(dsm, 2) || Buffer.alloc(0), 134));
    }
  }

  { // 2. Dueño identificado por LID
    const t = setup();
    await t.bot.handleMessage(message(OWNER_LID, photo('#s')));
    check('dueño oculto tras un LID: se le reconoce', t.stickers().length === 1);
    check('  el sticker lleva el nombre del paquete', t.stickers()[0]?.content.sticker.includes('"sticker-pack-name":"Pack"'));
  }

  { // 3. Desconocidos con el bot cerrado
    const t = setup();
    await t.bot.handleMessage(message(STRANGER_JID, photo('#s')));
    await t.bot.handleMessage(message(STRANGER_JID, video()));
    await t.bot.handleMessage(message(STRANGER_JID, text('#privado on')));
    await t.bot.handleMessage(message(STRANGER_JID, text('#ayuda')));
    await t.bot.handleMessage(message(GROUP_A, photo('#s'), { participant: STRANGER_JID }));
    check('desconocido con el bot cerrado: ninguna respuesta', t.sent.length === 0 && t.relayed.length === 0);
    check('  no puede cambiar ajustes', t.config.private === false);
  }

  { // 4. #privado on/off
    const t = setup();
    await t.bot.handleMessage(message(OWNER_JID, text('#privado on')));
    check('#privado on: se guarda', t.config.private === true && t.saves() === 1);
    await t.bot.handleMessage(message(STRANGER_JID, photo('#s')));
    check('  ahora un desconocido puede usar #s en privado', t.stickers().length === 1);
    await t.bot.handleMessage(message(STRANGER_JID, photo('#s')));
    check('  pero no dos veces seguidas (espera de 10 s)', t.stickers().length === 1);
    await t.bot.handleMessage(message('50366666666@s.whatsapp.net', video()));
    check('  su video sin comando no se convierte', t.relayed.length === 0);
    await t.bot.handleMessage(message(STRANGER_JID, text('#grupos on')));
    check('  sigue sin poder usar comandos del dueño', t.config.groups === false);
    await t.bot.handleMessage(message(OWNER_JID, text('#privado off')));
    await t.bot.handleMessage(message('50355555555@s.whatsapp.net', photo('#s')));
    check('#privado off: vuelve a ignorar a los demás', t.config.private === false && t.stickers().length === 1);
    await t.bot.handleMessage(message(OWNER_JID, text('#privado')));
    check('#privado sin on/off: dice cómo está', t.texts().at(-1)?.includes('no responde'));
  }

  { // 5. Grupos
    const t = setup();
    await t.bot.handleMessage(message(OWNER_JID, text('#listagrupos')));
    check('#listagrupos: lista ordenada', t.texts().at(-1)?.includes('1. Alfa\n2. Zeta'));
    await t.bot.handleMessage(message(GROUP_Z, photo('#s'), { participant: OWNER_JID }));
    check('al dueño le funciona en grupos aunque estén apagados', t.stickers().length === 1);
    await t.bot.handleMessage(message(OWNER_JID, text('#grupo on')));
    check('#grupo on (alias): se guarda', t.config.groups === true);
    await t.bot.handleMessage(message(GROUP_Z, photo('#s'), { participant: STRANGER_JID }));
    check('  un desconocido puede usarlo en cualquier grupo', t.stickers().length === 2);
    await t.bot.handleMessage(message(OWNER_JID, text('#permitir 1')));
    check('#permitir 1: solo queda Alfa', t.config.allowedGroups.join() === GROUP_A);
    await t.bot.handleMessage(message(GROUP_Z, photo('#s'), { participant: '50311111111@s.whatsapp.net' }));
    check('  en Zeta ya no responde a los demás', t.stickers().length === 2);
    await t.bot.handleMessage(message(GROUP_A, photo('#s'), { participant: '50322222222@s.whatsapp.net' }));
    check('  en Alfa sí', t.stickers().length === 3);
    await t.bot.handleMessage(message(GROUP_Z, text('#permitir'), { participant: OWNER_JID }));
    check('#permitir sin número dentro de un grupo', t.config.allowedGroups.includes(GROUP_Z));
    await t.bot.handleMessage(message(OWNER_JID, text('#permitir 9')));
    check('#permitir con número que no existe: avisa', t.texts().at(-1)?.includes('No hay un grupo con ese número'));
    await t.bot.handleMessage(message(OWNER_JID, text('#quitar 1')));
    await t.bot.handleMessage(message(OWNER_JID, text('#quitar 2')));
    check('#quitar: vacía la lista', t.config.allowedGroups.length === 0 && t.texts().at(-1)?.includes('vale para todos'));
  }

  { // 6. Mensajes del propio número del bot
    const t = setup({ config: { owner: '' } });
    await t.bot.handleMessage(message('50388888888@s.whatsapp.net', video(), { fromMe: true }));
    check('video que el bot manda a otra persona: no se toca', t.sent.length === 0 && t.relayed.length === 0);
    await t.bot.handleMessage(message(`${BOT}@s.whatsapp.net`, video(), { fromMe: true }));
    check('video en "Mensajes a mí mismo": sticker con sonido', t.relayed.length === 1);
    await t.bot.handleMessage(message('11111@lid', video(), { fromMe: true }));
    check('  también si ese chat llega como LID', t.relayed.length === 2);
    await t.bot.handleMessage(message('50388888888@s.whatsapp.net', photo('#s'), { fromMe: true }));
    check('comando escrito desde el número del bot en otro chat: funciona', t.stickers().length === 1);
  }

  { // 7. #s+a y #s respondiendo
    const t = setup();
    await t.bot.handleMessage(message(OWNER_JID, replyTo('#s+a', video(null, MUTE))));
    check('#s+a a un video sin audio: sticker normal y aviso', t.stickers().length === 1 && t.relayed.length === 0 && t.texts().some((x) => x.includes('no tiene audio')));
    await t.bot.handleMessage(message(OWNER_JID, replyTo('#s+a', video())));
    check('#s+a respondiendo a un video: sticker con sonido', t.relayed.length === 1);
    await t.bot.handleMessage(message(OWNER_JID, replyTo('#s', video())));
    check('#s respondiendo a un video: sticker animado sin sonido', t.stickers().length === 2 && t.relayed.length === 1 && t.stickers()[1].content.sticker.includes('ANIM'));
    await t.bot.handleMessage(message(OWNER_JID, photo('#s+a')));
    check('#s+a con una foto: explica que es para videos', t.texts().at(-1)?.includes('es para videos'));
    await t.bot.handleMessage(message(OWNER_JID, text('#s')));
    check('#s sin archivo: manda la ayuda', t.texts().at(-1)?.startsWith('Comandos:'));
    await t.bot.handleMessage(message(OWNER_JID, text('#ayuda')));
    check('#ayuda al dueño: incluye sus comandos', t.texts().at(-1)?.includes('#privado on/off'));
    await t.bot.handleMessage(message(OWNER_JID, text('hola, ¿cómo estás?')));
    await t.bot.handleMessage(message(OWNER_JID, photo()));
    check('texto normal o foto sin comando: no hace nada', t.texts().length === 4);
  }

  { // 8. Plan B
    const noSupport = setup({ sound: false });
    await noSupport.bot.handleMessage(message(OWNER_JID, video()));
    const voice = noSupport.sent.find((s) => s.content.audio);
    check('si Baileys no acepta el formato: sticker + nota de voz', noSupport.stickers().length === 1 && voice?.content.ptt === true && noSupport.relayed.length === 0);

    const rejected = setup({ relayFails: true });
    await rejected.bot.handleMessage(message(OWNER_JID, video()));
    check('si el envío con sonido falla: sticker + nota de voz', rejected.stickers().length === 1 && rejected.sent.some((s) => s.content.audio) && rejected.reactions().at(-1) === '✅');
  }

  { // 9. #s-name
    const t = setup();
    const quoted = { stickerMessage: { bytes: STICKER } };
    await t.bot.handleMessage(message(OWNER_JID, replyTo('#s-name “Mi Pack” “Gabo”', quoted)));
    const out = t.stickers()[0]?.content.sticker;
    check('#s-name: reenvía el sticker con nombre y autor nuevos', !!out && out.includes('"sticker-pack-name":"Mi Pack"') && out.includes('"sticker-pack-publisher":"Gabo"'));
    await t.bot.handleMessage(message(OWNER_JID, replyTo('#s-name pack autor', quoted)));
    check('#s-name sin comillas: explica cómo se usa', t.texts().at(-1)?.startsWith('Responde a un sticker'));
    await t.bot.handleMessage(message(OWNER_JID, text('#s-name "a" "b"')));
    check('#s-name sin responder a un sticker: explica cómo se usa', t.texts().length === 2);
    await t.bot.handleMessage(message(OWNER_JID, replyTo('#s-name "a" "b"', { stickerMessage: { bytes: Buffer.from('PK\x03\x04 no es webp') } })));
    check('#s-name con un sticker que no es webp: avisa', t.texts().at(-1)?.includes('no se puede renombrar') && t.reactions().at(-1) === '❌');
  }

  { // 10. Errores y límites
    const t = setup();
    await t.bot.handleMessage(message(OWNER_JID, { videoMessage: { bytes: Buffer.from('esto no es un video'), caption: '#s' } }));
    check('archivo dañado: ❌ y mensaje claro', t.reactions().at(-1) === '❌' && t.texts().at(-1)?.includes('No pude convertir'));
    await t.bot.handleMessage(message(OWNER_JID, { videoMessage: { bytes: VIDEO, fileLength: 50 * 1024 * 1024, caption: '#s' } }));
    check('archivo de más de 20 MB: lo dice', t.texts().at(-1)?.includes('20 MB'));
    await t.bot.handleMessage(message('status@broadcast', video(), { participant: OWNER_JID }));
    check('estados: se ignoran', t.texts().length === 2);
    const leftovers = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('stickerbot-') && !n.startsWith('stickerbot-bottest-'));
    check('no deja archivos temporales', leftovers.length === 0, leftovers.join(', '));
  }

  { // 12. Mensajes que estaban en cola (el bot apagado o reconectándose)
    const t = setup();
    const now = Math.floor(Date.now() / 1000);
    const queued = (secondsAgo, ts = now - secondsAgo) => ({ ...message(OWNER_JID, photo('#s')), messageTimestamp: ts });
    await t.bot.handleUpsert({ type: 'append', messages: [queued(3600)] });
    check('mensaje de una hora antes de encender el bot: se descarta', t.stickers().length === 0);
    await t.bot.handleUpsert({ type: 'append', messages: [queued(120)] });
    check('mensaje de 2 minutos antes de encender el bot: se descarta', t.stickers().length === 0);
    const recent = queued(-2);
    await t.bot.handleUpsert({ type: 'append', messages: [recent] });
    check('mensaje en cola con el bot ya encendido (corte de conexión): sí se procesa', t.stickers().length === 1);
    await t.bot.handleUpsert({ type: 'notify', messages: [recent] });
    check('el mismo mensaje dos veces: solo se atiende una', t.stickers().length === 1);
    await t.bot.handleUpsert({ type: 'append', messages: [queued(0, { low: now + 3, high: 0, toNumber() { return this.low; } })] });
    check('hora en formato Long: se entiende', t.stickers().length === 2);
    await t.bot.handleUpsert({ type: 'notify', messages: [message(OWNER_JID, photo('#s'))] });
    check('mensaje en vivo: se procesa', t.stickers().length === 3);
  }

  { // 11. Video largo
    const t = setup({ config: { maxSeconds: 2 } });
    await t.bot.handleMessage(message(OWNER_JID, video()));
    const bytes = t.relayed[0] && proto.Message.encode(t.relayed[0].content).finish();
    const stickerBytes = bytes && findBytesField(findBytesField(findBytesField(bytes, 134), 1), 26);
    const audio = stickerBytes && proto.Message.AudioMessage.decode(findBytesField(stickerBytes, 26));
    check('maxSeconds: el audio se corta igual que el video', audio?.seconds === 2, audio ? `${audio.seconds} s` : '');
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} prueba(s) fallaron.` : '\nTodo bien.');
process.exit(failed ? 1 : 0);
