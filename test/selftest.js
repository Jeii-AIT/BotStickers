// Prueba sin WhatsApp: codificación del sticker con sonido y conversión con ffmpeg.
// Uso: npm test

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { proto } from '@whiskeysockets/baileys';
import { addExif, extractAudio, imageToWebp, probeDuration, videoToWebp } from '../lib/convert.js';
import { selfTest } from '../lib/soundSticker.js';

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickerbot-test-'));
let failed = 0;

function check(name, ok, detail = '') {
  console.log(`${ok ? 'OK   ' : 'FALLO'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failed++;
}

try {
  check('formato de sticker con sonido', selfTest(proto));

  const video = path.join(dir, 'video.mp4');
  execFileSync(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=30:duration=7',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=7',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', video,
  ]);

  const duration = await probeDuration(video);
  check('leer duración', Math.abs(duration - 7) < 0.5, `${duration.toFixed(2)} s`);

  const { webp, seconds } = await videoToWebp(video, dir, Math.min(duration, 10));
  const animated = webp.toString('ascii', 8, 12) === 'WEBP' && webp.includes('ANIM');
  check('video a webp animado', animated, `${(webp.length / 1024).toFixed(0)} KB, ${seconds.toFixed(1)} s`);
  check('peso dentro del límite', webp.length <= 500 * 1024);

  const withExif = await addExif(webp, 'Prueba', 'yo');
  check('metadatos del paquete', withExif.includes('sticker-pack-name'));

  const sound = await extractAudio(video, dir, seconds);
  check('audio a ogg/opus', !!sound && sound.audio.includes('OpusHead'), sound ? `${sound.seconds} s, ${(sound.audio.length / 1024).toFixed(0)} KB` : '');
  check('forma de onda', sound?.waveform?.length === 64);

  const mute = path.join(dir, 'mute.mp4');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', video, '-an', '-c:v', 'copy', mute]);
  check('video sin audio devuelve null', (await extractAudio(mute, dir, 3)) === null);

  const image = path.join(dir, 'foto.png');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720', '-frames:v', '1', image]);
  const still = await imageToWebp(image, dir);
  check('foto a webp', still.toString('ascii', 8, 12) === 'WEBP', `${(still.length / 1024).toFixed(0)} KB`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} prueba(s) fallaron.` : '\nTodo bien.');
process.exit(failed ? 1 : 0);
