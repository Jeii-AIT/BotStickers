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

const bot = createBot({ baileys, config, saveConfig, log, soundSupported });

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
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version,
    browser: Browsers.ubuntu('Chrome'),
    logger: silent,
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

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') {
      // Lo que llegó con el bot apagado no se procesa.
      if (messages?.length) log(`${messages.length} mensaje(s) de cuando el bot estaba apagado: no se procesan. Mándalos otra vez.`);
      return;
    }
    for (const msg of messages || []) {
      try {
        await bot.handleMessage(msg);
      } catch (e) {
        log('Error procesando mensaje:', e.message);
      }
    }
  });
}

process.on('unhandledRejection', (e) => log('Error no controlado:', e?.message || e));
process.on('uncaughtException', (e) => log('Error no controlado:', e?.message || e));

connect().catch(onConnectError);
