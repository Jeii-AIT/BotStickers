// Conversión con ffmpeg: video/imagen -> sticker webp, y audio -> ogg/opus.

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import webpmux from 'node-webpmux';

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

const SIZE = 512;
const MAX_ANIMATED_BYTES = 480 * 1024; // WhatsApp admite hasta ~500 KB
const MAX_STATIC_BYTES = 100 * 1024;
const WAVEFORM_BARS = 64;

// De mejor a peor calidad; se baja hasta que el sticker pesa lo permitido.
const VIDEO_LEVELS = [
  { fps: 15, q: 45 },
  { fps: 15, q: 20 },
  { fps: 12, q: 8 },
  { fps: 10, q: 2 },
  { fps: 8, q: 1 },
];
const SHORTER_SECONDS = [8, 6, 4];
const MIN_SECONDS = 3;
const PROBE_SECONDS = 2; // muestra para estimar el peso
const PROBE_MARGIN = 0.85; // la muestra suele quedarse un poco corta
const IMAGE_QUALITIES = [85, 60, 35, 15];

const SQUARE =
  `scale=${SIZE}:${SIZE}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,` +
  `pad=${SIZE}:${SIZE}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;

const PAD_ONLY = `format=rgba,pad=${SIZE}:${SIZE}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;

function run(bin, args, { timeout = 600_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 32 * 1024 * 1024, encoding: 'buffer' }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (err.killed) {
        const text = 'La conversión tardó demasiado. Prueba con un video más corto.';
        return reject(Object.assign(new Error(`${bin} superó el tiempo límite`), { userMsg: text }));
      }
      const tail = String(stderr || '').trim().split('\n').slice(-2).join(' | ');
      reject(new Error(`${bin}: ${tail || err.message}`));
    });
  });
}

const ffmpeg = (args, opts) => run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], opts);

// Las conversiones van de una en una: un teléfono no aguanta varias a la vez.
let chain = Promise.resolve();
export function enqueue(job) {
  const result = chain.then(job);
  chain = result.catch(() => {});
  return result;
}

/** Duración en segundos, o 0 si no se pudo leer. */
export async function probeDuration(file) {
  try {
    const out = await run(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { timeout: 30_000 });
    return Number(String(out).trim()) || 0;
  } catch {
    return 0;
  }
}

/**
 * Copia pequeña del video: ya recortada a `seconds`, a 15 fps y del tamaño del
 * sticker. Las pasadas de webp salen de aquí y no vuelven a decodificar ni a
 * escalar el original (un TikTok es 1080x1920), que es lo lento en un teléfono.
 * @returns {Promise<string|null>} ruta de la copia, o null si no se pudo hacer
 */
async function prepareVideo(input, dir, seconds) {
  const output = path.join(dir, 'prepared.mkv');
  try {
    await ffmpeg([
      '-i', input, '-t', String(seconds),
      '-vf', `fps=${VIDEO_LEVELS[0].fps},scale=${SIZE}:${SIZE}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=bicubic`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-pix_fmt', 'yuv420p', '-an',
      output,
    ]);
    return output;
  } catch {
    return null;
  }
}

async function encodeVideo(source, output, seconds, { fps, q }) {
  await ffmpeg([
    '-i', source.file, '-t', String(seconds),
    '-vf', `fps=${fps},${source.prepared ? PAD_ONLY : SQUARE}`,
    // compression_level 4: el 6 pesa un 3 % menos pero tarda 20 veces más.
    '-c:v', 'libwebp', '-lossless', '0', '-compression_level', '4', '-q:v', String(q),
    '-pix_fmt', 'yuva420p', '-loop', '0', '-an',
    output,
  ]);
  return fs.readFile(output);
}

/**
 * Video -> webp animado de 512x512 que pese lo que WhatsApp permite.
 * Convierte 2 segundos de muestra por nivel de calidad para estimar el peso y
 * elegir el mejor nivel que cabe; así casi siempre basta una pasada completa.
 * Si ni la calidad más baja cabe, acorta el video.
 * @returns {Promise<{ webp: Buffer, seconds: number }>} seconds = duración final
 */
export async function videoToWebp(input, dir, seconds) {
  const output = path.join(dir, 'sticker.webp');
  const prepared = await prepareVideo(input, dir, seconds);
  const source = { file: prepared || input, prepared: !!prepared };
  const lastLevel = VIDEO_LEVELS.length - 1;

  let start = 0;
  if (seconds > PROBE_SECONDS * 2) {
    start = lastLevel;
    let estimate = 0;
    for (let i = 0; i <= lastLevel; i++) {
      const sample = await encodeVideo(source, output, PROBE_SECONDS, VIDEO_LEVELS[i]);
      estimate = (sample.length * seconds) / PROBE_SECONDS;
      if (estimate <= MAX_ANIMATED_BYTES * PROBE_MARGIN) {
        start = i;
        break;
      }
    }
    if (estimate > MAX_ANIMATED_BYTES * PROBE_MARGIN) {
      seconds = Math.max(MIN_SECONDS, Math.floor((seconds * MAX_ANIMATED_BYTES * PROBE_MARGIN) / estimate));
    }
  }

  let best = null;
  const keep = (webp, secs) => {
    if (!best || webp.length < best.webp.length) best = { webp, seconds: secs };
    return webp.length <= MAX_ANIMATED_BYTES;
  };

  // La estimación puede quedarse corta si el video se mueve más al final:
  // por eso se sigue bajando de nivel, y después de duración, hasta que quepa.
  for (let i = start; i <= lastLevel; i++) {
    if (keep(await encodeVideo(source, output, seconds, VIDEO_LEVELS[i]), seconds)) return best;
  }
  for (const shorter of SHORTER_SECONDS.filter((s) => s < seconds)) {
    if (keep(await encodeVideo(source, output, shorter, VIDEO_LEVELS[lastLevel]), shorter)) return best;
  }
  return best;
}

/** Imagen -> webp estático de 512x512. */
export async function imageToWebp(input, dir) {
  const output = path.join(dir, 'sticker.webp');
  let best = null;
  for (const q of IMAGE_QUALITIES) {
    await ffmpeg(['-i', input, '-vf', SQUARE, '-frames:v', '1', '-c:v', 'libwebp', '-q:v', String(q), '-pix_fmt', 'yuva420p', output]);
    const webp = await fs.readFile(output);
    if (!best || webp.length < best.length) best = webp;
    if (webp.length <= MAX_STATIC_BYTES) break;
  }
  return best;
}

async function waveformOf(oggFile) {
  try {
    const pcm = await ffmpeg(['-i', oggFile, '-f', 's16le', '-ac', '1', '-ar', '8000', '-']);
    const samples = pcm.length >> 1;
    if (!samples) return null;
    const perBar = Math.max(1, Math.floor(samples / WAVEFORM_BARS));
    const peaks = new Array(WAVEFORM_BARS).fill(0);
    for (let bar = 0; bar < WAVEFORM_BARS; bar++) {
      const end = Math.min(samples, (bar + 1) * perBar);
      for (let i = bar * perBar; i < end; i++) {
        const v = Math.abs(pcm.readInt16LE(i * 2));
        if (v > peaks[bar]) peaks[bar] = v;
      }
    }
    const max = Math.max(...peaks) || 1;
    return Buffer.from(peaks.map((p) => Math.round((p / max) * 99)));
  } catch {
    return null;
  }
}

/**
 * Saca el audio del video como ogg/opus, con la misma duración que el sticker.
 * @returns {Promise<{ audio: Buffer, seconds: number, waveform: Buffer|null } | null>} null si no hay audio
 */
export async function extractAudio(input, dir, seconds) {
  const output = path.join(dir, 'audio.ogg');
  try {
    await ffmpeg([
      '-i', input, '-vn', '-map', '0:a:0', '-t', String(seconds),
      '-af', 'aresample=48000:async=1:first_pts=0',
      '-c:a', 'libopus', '-b:a', '48k', '-ac', '1', '-ar', '48000',
      '-application', 'audio', '-map_metadata', '-1', '-f', 'ogg',
      output,
    ]);
  } catch {
    return null; // el video no trae pista de audio
  }
  const audio = await fs.readFile(output);
  if (audio.length <= 1024) return null;
  const real = await probeDuration(output);
  return { audio, seconds: Math.max(1, Math.round(real || seconds)), waveform: await waveformOf(output) };
}

/** Pone nombre de paquete y autor al sticker (metadatos EXIF que lee WhatsApp). */
export async function addExif(webp, packName, author) {
  try {
    const json = Buffer.from(JSON.stringify({
      'sticker-pack-id': `stickerbot-${Date.now()}`,
      'sticker-pack-name': packName,
      'sticker-pack-publisher': author,
      emojis: ['🎬'],
    }), 'utf8');
    const header = Buffer.from([
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57,
      0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
    ]);
    header.writeUInt32LE(json.length, 14);
    const img = new webpmux.Image();
    await img.load(webp);
    img.exif = Buffer.concat([header, json]);
    return await img.save(null);
  } catch {
    return webp; // sin metadatos sigue siendo un sticker válido
  }
}
