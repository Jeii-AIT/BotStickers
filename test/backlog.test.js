// Prueba de la entrega de mensajes atrasados, con un servidor de WhatsApp simulado.
import { EventEmitter } from 'node:events';
import { watchBacklog } from '../lib/backlog.js';

let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'OK   ' : 'FALLA'} ${name}${ok ? '' : ` ${detail}`}`);
  if (!ok) failed++;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Servidor simulado: entrega `total` mensajes en lotes de 100, uno por cada petición. */
function fakeServer(total, { deadAfter = Infinity } = {}) {
  const ws = new EventEmitter();
  ws.isOpen = true;
  let sent = 0;
  let requests = 0;
  const deliver = () => {
    if (sent >= deadAfter) return; // el servidor deja de contestar
    const n = Math.min(100, total - sent);
    for (let i = 0; i < n; i++) ws.emit('CB:message', { attrs: { offline: '1' } });
    sent += n;
    if (sent >= total) ws.emit('CB:ib,,offline', { content: [{ tag: 'offline', attrs: { count: String(total) } }] });
  };
  const sock = {
    ws,
    sendNode: async (node) => {
      if (node.content?.[0]?.tag === 'offline_batch') {
        requests++;
        setTimeout(deliver, 5);
      }
    },
  };
  const start = () => {
    ws.emit('CB:ib,,offline_preview', { content: [{ tag: 'offline_preview', attrs: { count: String(total) } }] });
    setTimeout(deliver, 5); // el primer lote lo pide Baileys
  };
  return { sock, start, sent: () => sent, requests: () => requests };
}

const fast = { quietMs: 20, stallMs: 80, maxStalls: 2 };

{ // 8409 atrasados, como en el teléfono: se reciben todos
  const logs = [];
  const server = fakeServer(8409);
  const w = watchBacklog(server.sock, { log: (...a) => logs.push(a.join(' ')), ...fast });
  server.start();
  check('8409 atrasados: mientras llegan, se descartan sin descifrar', w.skipping() === true);
  await wait(4000);
  check('8409 atrasados: se reciben todos', server.sent() === 8409, `recibidos ${server.sent()}`);
  check('8409 atrasados: termina', w.state().done);
  check('8409 atrasados: al terminar deja de descartar', w.skipping() === false);
  check('8409 atrasados: pide 84 lotes más', server.requests() === 84, `pidió ${server.requests()}`);
  check('8409 atrasados: avisa que está al día', logs.some((l) => l.startsWith('Listo: 8409')));
  check('8409 atrasados: muestra el avance', logs.some((l) => l.startsWith('Descartando atrasados')));
  const before = server.requests();
  await wait(300);
  check('al día: no pide más lotes', server.requests() === before);
}

{ // pocos atrasados: Baileys basta, no se pide nada ni se avisa
  const logs = [];
  const server = fakeServer(40);
  const small = watchBacklog(server.sock, { log: (...a) => logs.push(a.join(' ')), ...fast });
  server.start();
  await wait(300);
  check('40 atrasados: no se descarta nada sin descifrar', small.skipping() === false);
  check('40 atrasados: no pide lotes de más', server.requests() === 0, `pidió ${server.requests()}`);
  check('40 atrasados: no escribe nada', logs.length === 0, logs.join(' | '));
}

{ // sin atrasados
  const server = fakeServer(0);
  const w = watchBacklog(server.sock, { log: () => {}, ...fast });
  server.sock.ws.emit('CB:ib,,offline', { content: [] });
  await wait(200);
  check('sin atrasados: no pide nada', server.requests() === 0 && w.state().done);
}

{ // el servidor deja de entregar a medias: se insiste y luego se reconecta
  const logs = [];
  let stuck = 0;
  const server = fakeServer(1000, { deadAfter: 300 });
  watchBacklog(server.sock, { log: (...a) => logs.push(a.join(' ')), ...fast, onStuck: () => stuck++ });
  server.start();
  await wait(1200);
  check('entrega detenida: reconecta una sola vez', stuck === 1, `reconectó ${stuck}`);
  check('entrega detenida: lo avisa', logs.some((l) => l.includes('dejó de entregar')));
  const before = server.requests();
  await wait(300);
  check('entrega detenida: deja de pedir', server.requests() === before);
}

{ // el primer lote nunca llega: se pide de nuevo
  const server = fakeServer(500);
  watchBacklog(server.sock, { log: () => {}, ...fast });
  server.sock.ws.emit('CB:ib,,offline_preview', { content: [{ attrs: { count: '500' } }] });
  await wait(1000);
  check('primer lote perdido: se vuelve a pedir y termina', server.sent() === 500, `recibidos ${server.sent()}`);
}

{ // llega un mensaje en vivo a media cola: se deja de descartar antes de que Baileys lo vea
  const server = fakeServer(1000, { deadAfter: 200 });
  const w = watchBacklog(server.sock, { log: () => {}, quietMs: 20, stallMs: 5000 });
  let ignoredLive = null;
  server.sock.ws.on('CB:message', (node) => { if (!node.attrs.offline) ignoredLive = w.skipping(); });
  server.start();
  await wait(300);
  server.sock.ws.emit('CB:message', { attrs: { from: 'x' } });
  check('mensaje en vivo a media cola: no se descarta', ignoredLive === false);
  w.stop();
}

{ // socket viejo o cerrado: no pide nada
  const server = fakeServer(1000);
  watchBacklog(server.sock, { log: () => {}, ...fast, isCurrent: () => false });
  server.start();
  await wait(300);
  check('socket reemplazado: no pide lotes', server.requests() === 0);
}

console.log(failed ? `\n${failed} prueba(s) fallaron.` : '\nTodo bien.');
process.exit(failed ? 1 : 0);
