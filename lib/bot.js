// Lógica del bot: qué hace con cada mensaje que llega.
// No sabe nada de la conexión; recibe el socket con setSock().

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addExif, enqueue, extractAudio, imageToWebp, probeDuration, videoToWebp } from './convert.js';
import { sendSoundSticker } from './soundSticker.js';

const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const COOLDOWN_MS = 10_000; // solo para quien no es el dueño

const HELP =
  'Comandos:\n' +
  '• *#s* — foto o video a sticker\n' +
  '• *#s+a* — video a sticker con sonido\n' +
  '• *#s-name "paquete" "autor"* — cambia el nombre y el autor de un sticker (respondiendo al sticker)\n' +
  'Manda el comando junto con el archivo, o respondiendo a uno.';

const OWNER_HELP =
  '\n\nSolo para ti (dueño):\n' +
  '• *#privado on/off* — deja que otros usen el bot en chats privados\n' +
  '• *#grupos on/off* — deja que otros usen el bot en grupos\n' +
  '• *#listagrupos* — grupos donde está el bot\n' +
  '• *#permitir <número>* — el bot solo funciona en los grupos que permitas\n' +
  '• *#quitar <número>* — quita un grupo de los permitidos';

const STICKER_COMMANDS = new Set(['#s', '#s+a', '#s-name']);
const OWNER_COMMANDS = new Set(['#privado', '#grupos', '#listagrupos', '#permitir', '#quitar']);
const ALIASES = { '#grupo': '#grupos', '#sticker': '#s', '#stiker': '#s', '#help': '#ayuda' };
const SNAME_USAGE = 'Responde a un sticker con:\n#s-name "paquete" "autor"\nEjemplo: #s-name "mis stickers" "mi nombre"';
const SNAME_RE = /^#s-name\s+["“”]([^"“”]+)["“”]\s+["“”]([^"“”]+)["“”]/i;

/** Solo los dígitos del número de un JID ("50212345678:3@s.whatsapp.net" -> "50212345678"). */
export const digits = (jid) => String(jid ?? '').split('@')[0].split(':')[0].replace(/\D/g, '');

const CLOCK_SLACK_MS = 30_000; // margen por si el reloj del teléfono y el de WhatsApp no coinciden

/** Hora del mensaje en milisegundos (WhatsApp la manda en segundos, a veces como objeto Long). */
function timestampMs(msg) {
  const t = msg.messageTimestamp;
  const seconds = t && typeof t === 'object' ? (typeof t.toNumber === 'function' ? t.toNumber() : t.low) : Number(t);
  return (seconds || 0) * 1000;
}

const userError = (text) => Object.assign(new Error(text), { userMsg: text });

function unwrap(m) {
  for (let i = 0; i < 4 && m; i++) {
    // Envoltorios de WhatsApp: mensajes temporales, de una sola vista, y fotos o videos de un álbum.
    const inner =
      m.ephemeralMessage?.message || m.documentWithCaptionMessage?.message ||
      m.associatedChildMessage?.message || m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message || m.viewOnceMessageV2Extension?.message;
    if (!inner) break;
    m = inner;
  }
  return m;
}

function textOf(m) {
  return (
    m?.conversation || m?.extendedTextMessage?.text || m?.imageMessage?.caption ||
    m?.videoMessage?.caption || m?.documentMessage?.caption || ''
  ).trim();
}

function quotedOf(m) {
  for (const value of Object.values(m || {})) {
    const quoted = value?.contextInfo?.quotedMessage;
    if (quoted) return unwrap(quoted);
  }
  return null;
}

/** Foto o video de un mensaje, o null. */
function mediaOf(m) {
  if (!m) return null;
  if (m.imageMessage) return { node: m.imageMessage, type: 'image', isVideo: false };
  if (m.videoMessage) return { node: m.videoMessage, type: 'video', isVideo: true };
  const mime = m.documentMessage?.mimetype || '';
  if (mime.startsWith('video/')) return { node: m.documentMessage, type: 'document', isVideo: true };
  if (mime.startsWith('image/')) return { node: m.documentMessage, type: 'document', isVideo: false };
  return null;
}

/**
 * @param baileys módulo de Baileys ya importado
 * @param config ajustes en memoria (se modifican con los comandos del dueño)
 * @param saveConfig guarda `config` en disco
 * @param soundSupported si el formato de sticker con sonido pasó la autocomprobación
 * @param startedAt momento en que se encendió el bot; lo anterior se descarta
 * @param downloadContent descarga de media; por defecto la de Baileys
 */
export function createBot({ baileys, config, saveConfig, log, soundSupported, debug = false, startedAt = Date.now(), downloadContent = baileys.downloadContentFromMessage }) {
  let sock = null;
  const lastUse = new Map();
  const seen = new Set();
  let oldCount = 0;
  let oldTimer = null;

  async function isOwner(key) {
    if (!config.owner) return false;
    const isGroup = key.remoteJid.endsWith('@g.us');
    const ids = [key.participant, key.participantAlt, isGroup ? null : key.remoteJid, key.remoteJidAlt].filter(Boolean);
    for (const id of ids) {
      let jid = id;
      // WhatsApp a veces oculta el número detrás de un LID; Baileys guarda la equivalencia.
      if (id.endsWith('@lid')) {
        try {
          jid = (await sock.signalRepository?.lidMapping?.getPNForLID?.(id)) || '';
        } catch {
          jid = '';
        }
      }
      if (jid && !jid.endsWith('@lid') && digits(jid) === config.owner) return true;
    }
    return false;
  }

  /** Quién mandó el mensaje, para el registro: su número si se conoce, o su identificador oculto. */
  function describeSender(key) {
    const ids = [key.participantAlt, key.remoteJidAlt, key.participant, key.remoteJid].filter((id) => id && !id.endsWith('@g.us'));
    const phone = ids.find((id) => !id.endsWith('@lid'));
    return phone ? `+${digits(phone)}` : `un número oculto (${ids[0] || 'desconocido'})`;
  }

  /** ¿Es el chat del bot consigo mismo ("Mensajes a mí mismo")? */
  function isSelfChat(jid) {
    return [sock.user?.id, sock.user?.lid]
      .filter(Boolean)
      .some((me) => digits(me) === digits(jid) && me.split('@')[1] === jid.split('@')[1]);
  }

  const react = (msg, emoji) =>
    sock.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } }).catch(() => {});

  const reply = (msg, text) =>
    sock.sendMessage(msg.key.remoteJid, { text }, { quoted: msg }).catch((e) => log('No se pudo responder:', e.message));

  async function downloadBuffer(node, type) {
    if (Number(node.fileLength) > MAX_INPUT_BYTES) throw userError('El archivo pesa más de 20 MB.');
    const chunks = [];
    let size = 0;
    for await (const chunk of await downloadContent(node, type)) {
      size += chunk.length;
      if (size > MAX_INPUT_BYTES) throw userError('El archivo pesa más de 20 MB.');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async function makeSticker(msg, media, withSound) {
    const jid = msg.key.remoteJid;
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'stickerbot-'));
    const author = config.author || msg.pushName || '';
    try {
      await react(msg, '⏳');
      const input = path.join(dir, 'input');
      await fs.promises.writeFile(input, await downloadBuffer(media.node, media.type));

      if (!media.isVideo) {
        const sticker = await addExif(await imageToWebp(input, dir), config.packName, author);
        await sock.sendMessage(jid, { sticker }, { quoted: msg });
        return await react(msg, '✅');
      }

      const duration = (await probeDuration(input)) || Number(media.node.seconds) || config.maxSeconds;
      const { webp, seconds } = await videoToWebp(input, dir, Math.min(duration, config.maxSeconds));
      const sticker = await addExif(webp, config.packName, author);
      const sound = withSound ? await extractAudio(input, dir, seconds) : null;

      if (sound && soundSupported) {
        try {
          await sendSoundSticker(baileys, sock, jid, { sticker, ...sound }, { quoted: msg });
          log(`Enviado: sticker con sonido (${(sticker.length / 1024).toFixed(0)} KB, ${sound.seconds} s).`);
          return await react(msg, '✅');
        } catch (e) {
          log('Falló el sticker con sonido, va por separado:', e.message);
        }
      }

      await sock.sendMessage(jid, { sticker, isAnimated: true }, { quoted: msg });
      if (sound) {
        // Plan B: sticker normal y el audio como nota de voz.
        await sock.sendMessage(jid, { audio: sound.audio, mimetype: 'audio/ogg; codecs=opus', ptt: true });
      } else if (withSound) {
        await reply(msg, 'El video no tiene audio, va como sticker normal.');
      }
      log(`Enviado: sticker sin sonido (${(sticker.length / 1024).toFixed(0)} KB)${sound ? ' y el audio como nota de voz' : ''}.`);
      await react(msg, '✅');
    } catch (e) {
      log('Error haciendo sticker:', e.message);
      await react(msg, '❌');
      await reply(msg, e.userMsg || 'No pude convertir ese archivo. Prueba con otro.');
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** #s-name "paquete" "autor": reenvía el sticker citado con otro nombre y autor. */
  async function renameSticker(msg, content) {
    const jid = msg.key.remoteJid;
    const quotedSticker = quotedOf(content)?.stickerMessage;
    const match = textOf(content).match(SNAME_RE);
    if (!quotedSticker || !match) return reply(msg, SNAME_USAGE);

    try {
      await react(msg, '⏳');
      const original = await downloadBuffer(quotedSticker, 'sticker');
      const isWebp = original.toString('ascii', 0, 4) === 'RIFF' && original.toString('ascii', 8, 12) === 'WEBP';
      if (!isWebp) throw userError('Ese tipo de sticker no se puede renombrar.');

      const sticker = await addExif(original, match[1].trim(), match[2].trim());
      const isAnimated = original.indexOf('ANIM', 12, 'ascii') !== -1;
      await sock.sendMessage(jid, { sticker, isAnimated }, { quoted: msg });
      await react(msg, '✅');
    } catch (e) {
      log('Error en #s-name:', e.message);
      await react(msg, '❌');
      await reply(msg, e.userMsg || 'No pude renombrar ese sticker.');
    }
  }

  /** ¿Pueden usar el bot en este chat las personas que no son el dueño? */
  function openToOthers(isGroup, jid) {
    if (!isGroup) return config.private === true;
    if (config.groups !== true) return false;
    return !config.allowedGroups.length || config.allowedGroups.includes(jid);
  }

  async function fetchGroups() {
    const all = Object.values(await sock.groupFetchAllParticipating());
    return all
      .map((g) => ({ id: g.id, name: g.subject || 'Sin nombre' }))
      .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }) || a.id.localeCompare(b.id));
  }

  async function ownerCommand(msg, command, arg) {
    const jid = msg.key.remoteJid;

    if (command === '#privado' || command === '#grupos') {
      const key = command === '#privado' ? 'private' : 'groups';
      const where = command === '#privado' ? 'chats privados' : 'grupos';
      if (arg === 'on' || arg === 'off') {
        config[key] = arg === 'on';
        saveConfig();
        return reply(msg, arg === 'on'
          ? `Listo, otras personas ya pueden usar el bot en ${where}.`
          : `Listo, el bot ya no responde a otras personas en ${where}. Tú lo puedes seguir usando.`);
      }
      return reply(msg, `Ahora el bot ${config[key] ? 'responde' : 'no responde'} a otras personas en ${where}.\nUsa "${command} on" o "${command} off".`);
    }

    const groups = await fetchGroups();
    const groupsOffNote = config.groups ? '' : '\nOjo: el bot está apagado en grupos. Enciéndelo con "#grupos on".';

    if (command === '#listagrupos') {
      if (!groups.length) return reply(msg, 'El bot no está en ningún grupo.');
      const lines = groups.map((g, i) => `${i + 1}. ${g.name}${config.allowedGroups.includes(g.id) ? ' ✅' : ''}`);
      const footer = config.allowedGroups.length
        ? '✅ = grupo permitido. Usa "#permitir <número>" o "#quitar <número>".'
        : 'No hay grupos elegidos: vale para todos. Usa "#permitir <número>" para que solo funcione en los que elijas.';
      return reply(msg, `Grupos donde está el bot:\n${lines.join('\n')}\n\n${footer}${groupsOffNote}`);
    }

    // #permitir y #quitar: con número de #listagrupos, o sin número dentro del grupo.
    let group;
    if (arg) {
      group = groups[Number(arg) - 1];
      if (!Number.isInteger(Number(arg)) || !group) {
        return reply(msg, 'No hay un grupo con ese número. Usa "#listagrupos" para ver la lista.');
      }
    } else if (jid.endsWith('@g.us')) {
      group = groups.find((g) => g.id === jid) || { id: jid, name: 'este grupo' };
    } else {
      return reply(msg, `Escribe el número del grupo, por ejemplo "${command} 1". Usa "#listagrupos" para ver la lista.`);
    }

    const index = config.allowedGroups.indexOf(group.id);
    if (command === '#permitir') {
      if (index >= 0) return reply(msg, `"${group.name}" ya estaba permitido.${groupsOffNote}`);
      const first = !config.allowedGroups.length;
      config.allowedGroups.push(group.id);
      saveConfig();
      return reply(msg, (first
        ? `Listo, en grupos el bot ahora solo funciona en "${group.name}".`
        : `Listo, el bot también funciona en "${group.name}".`) + groupsOffNote);
    }
    if (index < 0) return reply(msg, `"${group.name}" no estaba en los grupos permitidos.`);
    config.allowedGroups.splice(index, 1);
    saveConfig();
    return reply(msg, config.allowedGroups.length
      ? `Listo, el bot ya no funciona en "${group.name}".`
      : `Listo, quité "${group.name}". Ya no hay grupos elegidos, así que vale para todos los grupos.${groupsOffNote}`);
  }

  /** Frena a quien no es el dueño si manda comandos muy seguidos. */
  function onCooldown(msg) {
    const sender = msg.key.participant || msg.key.remoteJid;
    if (Date.now() - (lastUse.get(sender) || 0) < COOLDOWN_MS) return true;
    if (lastUse.size > 1000) lastUse.clear();
    lastUse.set(sender, Date.now());
    return false;
  }

  async function handleMessage(msg) {
    const jid = msg.key?.remoteJid;
    if (!msg.message || !jid || jid === 'status@broadcast' || jid.endsWith('@newsletter')) return;

    const content = unwrap(msg.message);
    const [first = '', arg = ''] = textOf(content).toLowerCase().split(/\s+/);
    const command = ALIASES[first] || first;
    const isCommand = STICKER_COMMANDS.has(command) || OWNER_COMMANDS.has(command) || command === '#ayuda';
    const ownMedia = mediaOf(content);
    if (!isCommand && !ownMedia?.isVideo) return; // nada que hacer: ni se mira quién lo mandó

    const fromMe = !!msg.key.fromMe;
    const isGroup = jid.endsWith('@g.us');
    const owner = fromMe || (await isOwner(msg.key));
    const what = isCommand ? command : 'video sin comando';
    const where = isGroup ? 'un grupo' : 'chat privado';
    const who = fromMe ? 'el número del bot' : describeSender(msg.key);

    if (!owner && (OWNER_COMMANDS.has(command) || !openToOthers(isGroup, jid))) {
      // Los videos sueltos de un grupo no se anotan: llenarían la pantalla.
      if (isCommand || !isGroup) {
        log(`Ignorado: ${what} de ${who} en ${where}. No es el dueño (${config.owner ? `+${config.owner}` : 'no hay dueño configurado'}).`);
      }
      return;
    }

    if (!isCommand) {
      // Video sin comando: solo en el chat privado del dueño con el bot.
      const direct = !isGroup && (fromMe ? isSelfChat(jid) : owner);
      if (direct) {
        log(`Recibido: video de ${who}. Haciendo sticker con sonido...`);
        await enqueue(() => makeSticker(msg, ownMedia, true));
      } else if (!isGroup) {
        log(`Ignorado: video sin comando de ${who}. Sin comando solo vale en el chat del dueño con el bot; usa #s+a.`);
      }
      return;
    }
    log(`Recibido: ${what} de ${who} en ${where}.`);

    if (command === '#ayuda') return reply(msg, owner ? HELP + OWNER_HELP : HELP);
    if (OWNER_COMMANDS.has(command)) {
      try {
        return await ownerCommand(msg, command, arg);
      } catch (e) {
        log(`Error en ${command}:`, e.message);
        return reply(msg, 'No pude ver los grupos del bot. Prueba otra vez.');
      }
    }

    if (command === '#s-name') {
      if (!owner && onCooldown(msg)) return;
      return renameSticker(msg, content);
    }

    const withSound = command === '#s+a';
    const media = ownMedia || mediaOf(quotedOf(content));
    if (!media) return reply(msg, HELP);
    if (withSound && !media.isVideo) return reply(msg, '#s+a es para videos. Para fotos usa #s.');

    if (!owner && onCooldown(msg)) return;

    await enqueue(() => makeSticker(msg, media, withSound));
  }

  function noteOld() {
    oldCount++;
    clearTimeout(oldTimer);
    oldTimer = setTimeout(() => {
      log(`${oldCount} mensaje(s) antiguos, de cuando el bot estaba apagado: no se procesan.`);
      oldCount = 0;
    }, 3000);
    oldTimer.unref?.();
  }

  /**
   * Entrada de Baileys. Los mensajes en vivo llegan como "notify"; los que
   * WhatsApp tenía en cola llegan como "append". De esos se descartan todos
   * los anteriores al arranque del bot: solo responde desde que se enciende.
   * Los que quedan en cola por un corte de conexión con el bot ya encendido
   * sí se atienden.
   */
  async function handleUpsert({ messages, type }) {
    for (const msg of messages || []) {
      if (type !== 'notify' && timestampMs(msg) < startedAt - CLOCK_SLACK_MS) {
        noteOld();
        continue;
      }
      if (debug) {
        const kinds = Object.keys(unwrap(msg.message) || {}).join(',') || 'sin contenido';
        log(`[debug] ${type} chat=${msg.key?.remoteJid} fromMe=${!!msg.key?.fromMe} hace=${Math.round((Date.now() - timestampMs(msg)) / 1000)}s ${kinds} texto="${textOf(unwrap(msg.message)).slice(0, 20)}"`);
      }
      const id = msg.key?.id;
      if (id) {
        if (seen.has(id)) continue; // el mismo mensaje no se atiende dos veces
        seen.add(id);
        if (seen.size > 2000) seen.delete(seen.values().next().value);
      }
      try {
        await handleMessage(msg);
      } catch (e) {
        log('Error procesando mensaje:', e.message);
      }
    }
  }

  return {
    handleMessage,
    handleUpsert,
    setSock(value) {
      sock = value;
    },
  };
}
