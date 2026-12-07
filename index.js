// Bot personal de stickers para WhatsApp.
//   #s    foto o video -> sticker
//   #s+a  video        -> sticker con sonido
// Un video que el dueño le manda al bot (o que el bot se manda a sí mismo)
// se convierte en sticker con sonido sin escribir ningún comando.
//
// Este archivo solo se ocupa de los ajustes, la vinculación y la conexión.
// Lo que el bot hace con cada mensaje está en lib/bot.js.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import * as baileys from '@whiskeysockets/baileys';
import { createBot, digits } from './lib/bot.js';
import { patchProto, selfTest } from './lib/soundSticker.js';

const {
  default: makeWASocket,
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  proto,
  useMultiFileAuthState,
} = baileys;

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = path.join(ROOT, 'auth');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const EXIT_LOGGED_OUT = 2;

const DEFAULT_CONFIG = {
  owner: '', // tu número personal, solo dígitos con código de país
  private: false, // true = otras personas pueden usar el bot en chats privados (#privado)
  groups: false, // true = otras personas pueden usar el bot en grupos (#grupos)
  allowedGroups: [], // si no está vacío, en grupos solo funciona en estos (#permitir)
  packName: 'Mis stickers',
  author: '',
  maxSeconds: 10,
};

const log = (...args) => console.log(`[${new Date().toLocaleTimeString()}]`, ...args);

function loadConfig() {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    // primera vez, o archivo dañado: se usan los valores iniciales
  }
  const merged = { ...DEFAULT_CONFIG, ...saved };
  merged.owner = digits(process.env.OWNER_NUMBER || merged.owner);
  if (!Array.isArray(merged.allowedGroups)) merged.allowedGroups = [];
  if (!(Number(merged.maxSeconds) > 0)) merged.maxSeconds = DEFAULT_CONFIG.maxSeconds;
  if (merged.public !== undefined) {
    // Ajuste de la primera versión: "public" abría el bot en todos lados.
    if (merged.public === true) merged.private = merged.groups = true;
    delete merged.public;
  }
  return merged;
}

const config = loadConfig();

function saveConfig() {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

let currentSock = null;
let pairingNumber = digits(process.env.PAIRING_NUMBER);
let askedSetup = false;
let reconnects = 0;

async function askSetup() {
  if (!process.stdin.isTTY) return;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const validNumber = (n) => n.length >= 8 && n.length <= 15;

    console.log('\n¿Cómo quieres vincular el bot?\n  1. Con código (recomendado en Termux)\n  2. Con QR');
    let mode = '';
    while (mode !== '1' && mode !== '2') mode = (await rl.question('Escribe 1 o 2: ')).trim();

    if (mode === '1') {
      console.log('\nNúmero de WhatsApp del BOT, con código de país y sin espacios. Ejemplo: 50212345678');
      while (!validNumber(pairingNumber)) pairingNumber = digits(await rl.question('Número del bot: '));
    }

    if (!config.owner) {
      console.log('\nTu número PERSONAL (el dueño). Solo ese número podrá usar el bot.');
      console.log('Si vas a usar el bot desde su propio número, déjalo vacío y presiona Enter.');
      let owner = digits(await rl.question('Número del dueño: '));
      while (owner && !validNumber(owner)) owner = digits(await rl.question('No es válido. Número del dueño: '));
      config.owner = owner;
    }
    saveConfig();
  } finally {
    rl.close();
  }
}

function scheduleReconnect() {
  const delay = Math.min(5000 * 2 ** reconnects++, 60_000);
  log(`Reconectando en ${Math.round(delay / 1000)} s...`);
  setTimeout(() => connect().catch(onConnectError), delay);
}

function onConnectError(e) {
  log('No se pudo conectar:', e.message);
  scheduleReconnect();
}

patchProto(proto);
const soundSupported = selfTest(proto);
if (!soundSupported) {
  log('AVISO: esta versión de Baileys no acepta el formato de sticker con sonido.');
  log('#s+a mandará el sticker y el audio por separado.');
}

// STICKERBOT_DEBUG=1 anota cada mensaje que llega, para averiguar por qué no responde.
const debug = process.env.STICKERBOT_DEBUG === '1';
const bot = createBot({ baileys, config, saveConfig, log, soundSupported, debug });

/** Resume una línea del registro de Baileys (JSON) en un texto corto. */
function describeLogLine(line) {
  try {
    const { msg, err, error, trace } = JSON.parse(line);
    const detail = err?.message || error?.message || (typeof error === 'string' ? error : '') || trace || '';
    return `${msg || ''}${detail ? ` — ${String(detail).split(/\r?\n/)[0]}` : ''}`.slice(0, 300);
  } catch {
    return String(line).trim().slice(0, 300);
  }
}

async function connect() {
  let { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  if (!state.creds.registered && !askedSetup) {
    askedSetup = true;
    // Una vinculación a medias de un intento anterior impide vincular de nuevo.
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    ({ state, saveCreds } = await useMultiFileAuthState(AUTH_DIR));
    if (!pairingNumber) await askSetup();
  }

  const silent = pino({ level: 'silent' });
  // En modo debug se ven en pantalla los avisos y errores internos de Baileys.
  const logger = debug
    ? pino({ level: 'warn' }, { write: (line) => log('[baileys]', describeLogLine(line)) })
    : silent;
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version,
    browser: Browsers.ubuntu('Chrome'),
    logger,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, silent) },
    markOnlineOnConnect: false,
    syncFullHistory: false,
    getMessage: async () => undefined,
  });
  currentSock = sock;
  bot.setSock(sock);

  sock.ev.on('creds.update', saveCreds);

  if (!state.creds.registered && pairingNumber) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(pairingNumber);
        console.log(`\nCódigo de vinculación: ${code.match(/.{1,4}/g).join('-')}`);
        console.log('En el WhatsApp del bot: Dispositivos vinculados > Vincular un dispositivo > Vincular con el número de teléfono.\n');
      } catch (e) {
        log('No se pudo pedir el código:', e.message);
      }
    }, 3000);
  }

  // WhatsApp entrega los mensajes atrasados de 100 en 100 y espera a que le pidan
  // el siguiente lote. Baileys solo pide el primero, así que con más de 100 en cola
  // nunca termina y los mensajes nuevos no llegan. Aquí se piden los lotes que faltan.
  let backlogTotal = 0;
  let backlogSeen = 0;
  let backlogDone = false;
  let backlogTimer = null;
  let backlogLogged = 0;
  const askNextBatch = () => {
    if (backlogDone || sock !== currentSock || !sock.ws.isOpen) return;
    if (backlogSeen - backlogLogged >= 1000) {
      backlogLogged = backlogSeen;
      log(`Poniéndose al día: ${backlogSeen} de ${backlogTotal} mensajes atrasados...`);
    }
    sock
      .sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] })
      .catch((e) => log('No se pudo pedir el siguiente lote:', e.message));
  };
  const onBacklogNode = (node) => {
    if (backlogDone || !backlogTotal || !node.attrs?.offline) return;
    backlogSeen++;
    clearTimeout(backlogTimer);
    backlogTimer = setTimeout(askNextBatch, 1500); // el lote terminó de llegar
  };
  for (const tag of ['message', 'receipt', 'notification', 'call']) sock.ws.on(`CB:${tag}`, onBacklogNode);
  sock.ws.on('CB:ib,,offline_preview', (node) => {
    backlogTotal = Number(node.content?.[0]?.attrs?.count) || 0;
    if (backlogTotal > 100) log(`WhatsApp tiene ${backlogTotal} mensajes atrasados. El bot responderá cuando termine de recibirlos.`);
  });
  sock.ws.on('CB:ib,,offline', () => {
    backlogDone = true;
    clearTimeout(backlogTimer);
    log('Al día: el bot ya recibe mensajes nuevos.');
  });

  if (debug) {
    // Lo que manda el servidor, antes de descifrarlo: dice si el mensaje llega al bot o no.
    sock.ws.on('CB:message', (node) => {
      const a = node.attrs || {};
      if (!a.offline) log(`[debug] llega mensaje del servidor: de=${a.from} tipo=${a.type} (en vivo)`);
    });
  }

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr && !pairingNumber) {
      console.log('\nEscanea este QR desde el WhatsApp del bot (Dispositivos vinculados):');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') {
      reconnects = 0;
      log(`Bot conectado como +${digits(sock.user?.id)}.`);
      log(config.owner ? `Dueño: +${config.owner}.` : 'Sin dueño: el bot solo obedece a su propio número.');
      log(`Otras personas: privado ${config.private ? 'ON' : 'OFF'}, grupos ${config.groups ? 'ON' : 'OFF'}.`);
    }
    if (connection === 'close' && sock === currentSock) {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        log('WhatsApp cerró la sesión. Inicia el bot otra vez para vincularlo de nuevo.');
        process.exit(EXIT_LOGGED_OUT);
      }
      if (code === DisconnectReason.restartRequired) reconnects = 0;
      log(`Conexión cerrada (código ${code ?? 'desconocido'}).`);
      scheduleReconnect();
    }
  });

  sock.ev.on('messages.upsert', bot.handleUpsert);
}

process.on('unhandledRejection', (e) => log('Error no controlado:', e?.message || e));
process.on('uncaughtException', (e) => log('Error no controlado:', e?.message || e));

connect().catch(onConnectError);
