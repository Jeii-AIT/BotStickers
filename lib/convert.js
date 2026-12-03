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
const IMAGE_QUALITIES = [85, 60, 35, 15];

const SQUARE =
  `scale=${SIZE}:${SIZE}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,` +
  `pad=${SIZE}:${SIZE}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;

function run(bin, args, { timeout = 180_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 32 * 1024 * 1024, encoding: 'buffer' }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const tail = String(stderr || '').trim().split('\n').slice(-2).join(' | ');
      reject(new Error(err.killed ? `${bin} tardó demasiado` : `${bin}: ${tail || err.message}`));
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

async function encodeVideo(input, output, seconds, { fps, q }) {
  await ffmpeg([
    '-i', input, '-t', String(seconds),
    '-vf', `fps=${fps},${SQUARE}`,
    '-c:v', 'libwebp', '-lossless', '0', '-compression_level', '6', '-q:v', String(q),
    '-pix_fmt', 'yuva420p', '-loop', '0', '-an',
    output,
  ]);
  return fs.readFile(output);
}

/**
 * Video -> webp animado de 512x512 que pese lo que WhatsApp permite.
 * Primero baja la calidad; si no alcanza, acorta el video.
 * @returns {Promise<{ webp: Buffer, seconds: number }>} seconds = duración final
 */
export async function videoToWebp(input, dir, seconds) {
  const output = path.join(dir, 'sticker.webp');
  let best = null;
  const keep = (webp, secs) => {
    if (!best || webp.length < best.webp.length) best = { webp, seconds: secs };
    return webp.length <= MAX_ANIMATED_BYTES;
  };

  for (let i = 0; i < VIDEO_LEVELS.length; i++) {
    const webp = await encodeVideo(input, output, seconds, VIDEO_LEVELS[i]);
    if (keep(webp, seconds)) return best;
    // Si va muy pasado de peso, se salta un nivel para no perder tiempo.
    if (webp.length > MAX_ANIMATED_BYTES * 2 && i + 2 < VIDEO_LEVELS.length) i++;
  }
  const lowest = VIDEO_LEVELS[VIDEO_LEVELS.length - 1];
  for (const shorter of SHORTER_SECONDS.filter((s) => s < seconds)) {
    const webp = await encodeVideo(input, output, shorter, lowest);
    if (keep(webp, shorter)) return best;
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
