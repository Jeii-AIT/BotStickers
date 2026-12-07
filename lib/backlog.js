// Mensajes atrasados: lo que WhatsApp guardó mientras el bot estaba apagado.
//
// WhatsApp los entrega de 100 en 100 y espera a que le pidan el siguiente lote.
// Baileys solo pide el primero, así que con más de 100 en cola la entrega nunca
// termina y los mensajes nuevos no llegan. Aquí se piden los lotes que faltan.

const BATCH = '100';
const TAGS = ['message', 'receipt', 'notification', 'call'];

/**
 * @param sock socket de Baileys (se usan sock.ws y sock.sendNode)
 * @param isCurrent dice si este socket sigue siendo el activo
 * @param quietMs silencio que indica que un lote terminó de llegar
 * @param stallMs espera antes de volver a pedir un lote que no llegó
 * @param maxStalls reintentos seguidos sin recibir nada antes de reconectar
 * @param onStuck se llama si WhatsApp deja de entregar; lo normal es reconectar
 */
export function watchBacklog(sock, { log, isCurrent = () => true, quietMs = 200, stallMs = 20_000, maxStalls = 3, onStuck = () => {} }) {
  let total = 0;
  let seen = 0;
  let logged = 0;
  let stalls = 0;
  let done = false;
  let timer = null;

  const active = () => !done && isCurrent() && sock.ws.isOpen;

  function stop() {
    done = true;
    clearTimeout(timer);
  }

  function schedule(ms, fn) {
    clearTimeout(timer);
    timer = setTimeout(fn, ms);
    timer.unref?.();
  }

  function ask() {
    if (!active()) return;
    if (seen - logged >= 2000) {
      logged = seen;
      log(`Descartando atrasados: ${seen} de ${total}...`);
    }
    Promise.resolve(sock.sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: BATCH } }] }))
      .catch((e) => log('No se pudo pedir el siguiente lote:', e.message));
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
      seen++;
      stalls = 0;
      schedule(quietMs, ask); // el lote terminó de llegar cuando hay silencio
    });
  }

  sock.ws.on('CB:ib,,offline_preview', (node) => {
    total = Number(node?.content?.[0]?.attrs?.count) || 0;
    if (total > Number(BATCH)) {
      log(`Descartando ${total} mensajes atrasados de cuando el bot estaba apagado...`);
    }
    // Baileys ya pide el primer lote; si no llega nada, se insiste.
    if (total) schedule(stallMs, onStall);
  });

  function finish() {
    if (done) return;
    const hadBacklog = total > Number(BATCH);
    stop();
    if (hadBacklog) log(`Listo: ${seen} mensajes atrasados descartados. El bot ya atiende mensajes nuevos.`);
  }

  sock.ws.on('CB:ib,,offline', finish);

  return {
    stop,
    /**
     * Mientras llega una cola grande, sus mensajes se descartan sin descifrarlos
     * (para Baileys: shouldIgnoreJid). Así el bot queda listo en segundos.
     */
    skipping: () => !done && total > Number(BATCH),
    state: () => ({ total, seen, done }),
  };
}
