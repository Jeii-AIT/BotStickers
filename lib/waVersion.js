// Versión de WhatsApp Web con la que se conecta el bot.
// Preguntarla por internet en cada arranque lo retrasa, así que se guarda en un
// archivo: se usa la guardada de inmediato y se renueva aparte para la próxima vez.

import fs from 'node:fs';

const isVersion = (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isInteger);

/**
 * @param {object} opts
 * @param {string} opts.file dónde se guarda la versión
 * @param {() => Promise<{version: number[], isLatest: boolean}>} opts.fetchLatest consulta por internet
 * @param {number} [opts.timeoutMs] espera máxima cuando no hay versión guardada
 */
export function createVersionSource({ file, fetchLatest, timeoutMs = 5000 }) {
  function read() {
    try {
      const { version } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (isVersion(version)) return version;
    } catch {
      // todavía no se ha guardado ninguna, o el archivo está dañado
    }
    return null;
  }

  async function refresh() {
    const { version, isLatest } = await fetchLatest();
    if (!isLatest || !isVersion(version)) return null;
    try {
      fs.writeFileSync(file, JSON.stringify({ version }));
    } catch {
      // sin poder guardarla, se vuelve a preguntar la próxima vez
    }
    return version;
  }

  /**
   * Devuelve la versión guardada sin esperar a internet. Solo si no hay ninguna
   * espera a la consulta; sin respuesta devuelve null (Baileys usa la que trae incluida).
   */
  async function get() {
    const saved = read();
    const fresh = refresh().catch(() => null);
    if (saved) return saved;
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs, null);
    });
    try {
      return await Promise.race([fresh, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** WhatsApp rechazó la versión guardada: la próxima conexión espera a la consulta. */
  function forget() {
    fs.rmSync(file, { force: true });
  }

  return { get, forget };
}
