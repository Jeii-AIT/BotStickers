// Mensajes atrasados: lo que WhatsApp guardó mientras el bot estaba apagado.
//
// WhatsApp los entrega de 100 en 100 y espera a que le pidan el siguiente lote.
// Baileys solo pide el primero, así que con más de 100 en cola la entrega nunca
// termina y los mensajes nuevos no llegan. Aquí se piden los lotes que faltan.
//
// WhatsApp no entrega mensajes nuevos hasta vaciar esa cola, así que se vacía lo
// más rápido posible: se piden varios lotes por adelantado y, en cuanto llega uno
// completo, se pide otro sin esperar.

const BATCH = '100';
const BATCH_SIZE = Number(BATCH);
const TAGS = ['message', 'receipt', 'notification', 'call'];

/**
 * @param sock socket de Baileys (se usan sock.ws y sock.sendNode)
 * @param isCurrent dice si este socket sigue siendo el activo
 * @param quietMs silencio que indica que un lote terminó de llegar
 * @param ahead lotes que se piden por adelantado (0 = de uno en uno)
 * @param stallMs espera antes de volver a pedir un lote que no llegó
 * @param maxStalls reintentos seguidos sin recibir nada antes de reconectar
 * @param onStuck se llama si WhatsApp deja de entregar; lo normal es reconectar
 */
export function watchBacklog(sock, { log, isCurrent = () => true, quietMs = 200, ahead = 20, stallMs = 20_000, maxStalls = 3, onStuck = () => {} }) {
  let total = 0;
  let seen = 0; // mensajes distintos recibidos
  let repeated = 0;
  const ids = new Set();
  let logged = 0;
  let stalls = 0;
  let done = false;
  let timer = null;
  let startedAt = 0;

  const active = () => !done && isCurrent() && sock.ws.isOpen;

  function stop() {
    done = true;
    clearTimeout(timer);
    ids.clear();
  }

  function schedule(ms, fn) {
    clearTimeout(timer);
    timer = setTimeout(fn, ms);
    timer.unref?.();
  }

  function request() {
    Promise.resolve(sock.sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: BATCH } }] }))
      .catch((e) => log('No se pudo pedir el siguiente lote:', e.message));
  }

  function ask() {
    if (!active()) return;
    request();
    schedule(stallMs, onStall); // por si este lote no llega
  }

  function onStall() {
    if (!active()) return;
    if (++stalls > maxStalls) {
      stop();
      log(`WhatsApp dejó de entregar los mensajes atrasados (${seen} de ${total}). Reconectando...`);
      return onStuck();
    }
    ask();
  }

  for (const tag of TAGS) {
    // prependListener: se entera antes que Baileys, para que un mensaje en vivo no se descarte.
    sock.ws.prependListener(`CB:${tag}`, (node) => {
      if (done || !total) return;
      if (!node?.attrs?.offline) {
        // Llegó algo en vivo: WhatsApp ya terminó con los atrasados.
        if (tag === 'message') finish();
        return;
      }
      stalls = 0;
      schedule(quietMs, ask); // respaldo: si hay silencio y no terminó, se pide otro
      // Si WhatsApp repite mensajes por pedirle lotes por adelantado, los repetidos
      // no cuentan: así no se piden más lotes a cuenta de ellos.
      const a = node.attrs;
      if (a.id) {
        const key = `${tag}|${a.id}|${a.from}|${a.participant || ''}|${a.type || ''}|${a.t || ''}`;
        if (ids.has(key)) {
          repeated++;
          return;
        }
        ids.add(key);
      }
      seen++;
      if (seen - logged >= 2000) {
        logged = seen;
        log(`Descartando atrasados: ${seen} de ${total}...`);
      }
      // Llegó un lote completo: se pide otro ya, sin esperar al silencio.
      if (seen % BATCH_SIZE === 0 && active()) request();
    });
  }

  sock.ws.on('CB:ib,,offline_preview', (node) => {
    total = Number(node?.content?.[0]?.attrs?.count) || 0;
    startedAt = Date.now();
    if (total > BATCH_SIZE) {
      log(`Descartando ${total} mensajes atrasados de cuando el bot estaba apagado...`);
      // Baileys ya pide el primer lote; aquí se piden algunos más por adelantado.
      const extra = Math.min(ahead, Math.ceil(total / BATCH_SIZE) - 1);
      for (let i = 0; i < extra && active(); i++) request();
    }
    // Si no llega nada, se insiste.
    if (total) schedule(stallMs, onStall);
  });

  function finish() {
    if (done) return;
    const hadBacklog = total > BATCH_SIZE;
    stop();
    if (hadBacklog) {
      const secs = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      log(`Listo en ${secs} s: ${seen} mensajes atrasados descartados. El bot ya atiende mensajes nuevos.`);
    }
  }

  sock.ws.on('CB:ib,,offline', finish);

  return {
    stop,
    /**
     * Mientras llega una cola grande, sus mensajes se descartan sin descifrarlos
     * (para Baileys: shouldIgnoreJid). Así el bot queda listo en segundos.
     */
    skipping: () => !done && total > BATCH_SIZE,
    state: () => ({ total, seen, repeated, done }),
  };
}
