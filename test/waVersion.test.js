// Prueba de la versión de WhatsApp Web guardada: el arranque no espera a internet.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVersionSource } from '../lib/waVersion.js';

let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'OK   ' : 'FALLA'} ${name}${ok ? '' : ` ${detail}`}`);
  if (!ok) failed++;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickerbot-version-'));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Consulta simulada: contesta `version` tras `ms`; cuenta las llamadas. */
function fakeFetch(version, { ms = 0, isLatest = true, fail = false } = {}) {
  const f = async () => {
    f.calls++;
    await wait(ms);
    if (fail) throw new Error('sin internet');
    return { version, isLatest };
  };
  f.calls = 0;
  return f;
}

{ // primera vez: no hay versión guardada, se espera a la consulta y se guarda
  const file = path.join(dir, 'a.json');
  const source = createVersionSource({ file, fetchLatest: fakeFetch([2, 3000, 111], { ms: 30 }) });
  const version = await source.get();
  check('sin versión guardada: usa la de internet', same(version, [2, 3000, 111]), JSON.stringify(version));
  check('la guarda para el próximo arranque', same(JSON.parse(fs.readFileSync(file, 'utf8')).version, [2, 3000, 111]));
}

{ // con versión guardada: contesta sin esperar a una consulta lenta, y la renueva aparte
  const file = path.join(dir, 'b.json');
  fs.writeFileSync(file, JSON.stringify({ version: [2, 3000, 111] }));
  const fetchLatest = fakeFetch([2, 3000, 222], { ms: 300 });
  const source = createVersionSource({ file, fetchLatest });
  const started = Date.now();
  const version = await source.get();
  const took = Date.now() - started;
  check('con versión guardada: la usa', same(version, [2, 3000, 111]), JSON.stringify(version));
  check('con versión guardada: no espera a internet', took < 100, `tardó ${took} ms`);
  await wait(400);
  check('la renueva aparte para el próximo arranque', same(JSON.parse(fs.readFileSync(file, 'utf8')).version, [2, 3000, 222]));
  check('una sola consulta por arranque', fetchLatest.calls === 1, `consultas ${fetchLatest.calls}`);
}

{ // sin internet y con versión guardada: arranca igual y no pierde la guardada
  const file = path.join(dir, 'c.json');
  fs.writeFileSync(file, JSON.stringify({ version: [2, 3000, 111] }));
  const source = createVersionSource({ file, fetchLatest: fakeFetch(null, { fail: true }) });
  check('sin internet: usa la guardada', same(await source.get(), [2, 3000, 111]));
  await wait(30);
  check('sin internet: la guardada sigue ahí', same(JSON.parse(fs.readFileSync(file, 'utf8')).version, [2, 3000, 111]));
}

{ // la consulta falló y devolvió la versión de reserva: no se guarda
  const file = path.join(dir, 'd.json');
  fs.writeFileSync(file, JSON.stringify({ version: [2, 3000, 111] }));
  const source = createVersionSource({ file, fetchLatest: fakeFetch([2, 3000, 5], { isLatest: false }) });
  await source.get();
  await wait(30);
  check('versión de reserva: no reemplaza la guardada', same(JSON.parse(fs.readFileSync(file, 'utf8')).version, [2, 3000, 111]));
}

{ // sin versión guardada y sin respuesta: no se queda esperando para siempre
  const file = path.join(dir, 'e.json');
  const source = createVersionSource({ file, fetchLatest: fakeFetch([2, 3000, 111], { ms: 2000 }), timeoutMs: 100 });
  const started = Date.now();
  const version = await source.get();
  const took = Date.now() - started;
  check('internet lento la primera vez: deja de esperar', version === null && took < 600, `versión ${JSON.stringify(version)}, ${took} ms`);
}

{ // sin versión guardada y sin internet: null, Baileys usa la incluida
  const file = path.join(dir, 'f.json');
  const source = createVersionSource({ file, fetchLatest: fakeFetch(null, { fail: true }) });
  check('sin internet la primera vez: sigue sin versión', (await source.get()) === null);
  check('sin internet la primera vez: no guarda nada', !fs.existsSync(file));
}

{ // archivo dañado: se trata como si no hubiera versión guardada
  const file = path.join(dir, 'g.json');
  fs.writeFileSync(file, '{"version": "2.3000"');
  const source = createVersionSource({ file, fetchLatest: fakeFetch([2, 3000, 333]) });
  check('archivo dañado: usa la de internet', same(await source.get(), [2, 3000, 333]));
}

{ // WhatsApp rechazó la versión guardada: la próxima conexión espera a la consulta
  const file = path.join(dir, 'h.json');
  fs.writeFileSync(file, JSON.stringify({ version: [2, 3000, 1] }));
  const source = createVersionSource({ file, fetchLatest: fakeFetch([2, 3000, 444], { ms: 50 }) });
  source.forget();
  check('versión rechazada: la siguiente es la de internet', same(await source.get(), [2, 3000, 444]));
  source.forget();
  source.forget();
  check('olvidar dos veces no falla', !fs.existsSync(file));
}

await wait(2100); // deja terminar la consulta lenta antes de borrar la carpeta
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} prueba(s) fallaron.` : '\nTodo bien.');
process.exit(failed ? 1 : 0);
