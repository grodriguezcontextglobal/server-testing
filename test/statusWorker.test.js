'use strict';

/**
 * Lógica del vigilante externo (cloudflare/status-worker).
 *
 * Se prueba desde aquí, con la suite del servidor, porque es la que decide QUÉ
 * VE UN CLIENTE en la página de estado pública. Equivocarse ahí no es un bug
 * interno: es anunciar una caída que no existe, y eso quema la credibilidad de
 * la página — que es lo único que la hace valer como herramienta de venta.
 *
 * El Worker es un módulo ESM, así que se carga con import() dinámico desde este
 * test CommonJS.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const load = () => import('../cloudflare/status-worker/src/index.js');

/* ---------------------------------------------------------------- *
 * Cómo se traduce una respuesta a estado
 * ---------------------------------------------------------------- */

test('/ready: 503 es caída, degraded es degradado, 200 limpio es operativo', async () => {
  const { CHECKS } = await load();
  const core = CHECKS.find((c) => c.key === 'core_services');

  assert.strictEqual(core.evaluate({ ok: false, status: 503 }, { status: 'unready' }), 'down');
  assert.strictEqual(core.evaluate({ ok: true, status: 200 }, { status: 'degraded' }), 'degraded');
  assert.strictEqual(core.evaluate({ ok: true, status: 200 }, { status: 'ready' }), 'operational');
});

test('/ready sin cuerpo legible no se inventa un degradado', async () => {
  const { CHECKS } = await load();
  const core = CHECKS.find((c) => c.key === 'core_services');

  assert.strictEqual(core.evaluate({ ok: true, status: 200 }, null), 'operational');
});

/* ---------------------------------------------------------------- *
 * El freno al parpadeo — lo que se publica no es el último sondeo
 * ---------------------------------------------------------------- */

test('la primera observación se fija sin avisar', async () => {
  const { nextState } = await load();
  const result = nextState(null, 'operational');

  assert.strictEqual(result.status, 'operational');
  assert.strictEqual(result.first, true, 'un despliegue nuevo no abre con un "recuperado"');
});

test('un fallo suelto NO cambia lo publicado', async () => {
  const { nextState } = await load();
  const previous = { status: 'operational', failures: 0 };

  const result = nextState(previous, 'down');

  assert.strictEqual(result.status, 'operational', 'un tropiezo de red no anuncia una caida');
  assert.strictEqual(result.changed, false);
  assert.strictEqual(result.failures, 1);
});

test('dos fallos seguidos sí la publican', async () => {
  const { nextState } = await load();

  const first = nextState({ status: 'operational', failures: 0 }, 'down');
  const second = nextState({ status: first.status, failures: first.failures }, 'down');

  assert.strictEqual(second.status, 'down');
  assert.strictEqual(second.changed, true);
});

test('un sondeo bueno en medio reinicia la cuenta', async () => {
  const { nextState } = await load();

  const failing = nextState({ status: 'operational', failures: 0 }, 'down');
  const recovered = nextState({ status: failing.status, failures: failing.failures }, 'operational');

  assert.strictEqual(recovered.failures, 0);
  assert.strictEqual(recovered.changed, false, 'seguia publicado como operational');

  // Y el siguiente fallo vuelve a empezar de cero, no hereda el de antes.
  const again = nextState({ status: recovered.status, failures: recovered.failures }, 'down');
  assert.strictEqual(again.status, 'operational');
  assert.strictEqual(again.failures, 1);
});

test('salir del verde hacia degraded cuesta lo mismo que hacia down', async () => {
  const { nextState } = await load();

  const once = nextState({ status: 'operational', failures: 0 }, 'degraded');
  assert.strictEqual(once.status, 'operational', 'lo que se frena es abandonar el verde');

  const twice = nextState({ status: once.status, failures: once.failures }, 'degraded');
  assert.strictEqual(twice.status, 'degraded');
  assert.strictEqual(twice.changed, true);
});

test('la recuperación es inmediata: un solo sondeo bueno basta', async () => {
  const { nextState } = await load();

  const result = nextState({ status: 'down', failures: 2 }, 'operational');

  assert.strictEqual(result.status, 'operational');
  assert.strictEqual(result.changed, true, 'anunciar de mas una recuperacion dura un minuto');
});

/* ---------------------------------------------------------------- *
 * Lo que Kuma empuja
 * ---------------------------------------------------------------- */

test('los latidos de Kuma se traducen, y lo pendiente no cuenta como un hecho', async () => {
  const { kumaStatus } = await load();

  assert.strictEqual(kumaStatus(1), 'operational');
  assert.strictEqual(kumaStatus(0), 'down');
  assert.strictEqual(kumaStatus(2), null, 'pending todavia no es una caida');
  assert.strictEqual(kumaStatus(3), null, 'mantenimiento tampoco');
});

test('un monitor sin mapear se ignora: crear uno en Kuma no cambia la página pública', async () => {
  const { MONITOR_COMPONENT } = await load();

  assert.strictEqual(MONITOR_COMPONENT['Delete worker'], 'background_jobs');
  assert.strictEqual(MONITOR_COMPONENT['Monitor nuevo que alguien creo'], undefined);
  assert.strictEqual(
    MONITOR_COMPONENT['API readiness'],
    undefined,
    'las dependencias las sondea el Worker; dos fuentes no pueden pisar el mismo componente'
  );
});

test('un worker parado degrada el componente, no lo tumba', async () => {
  const { componentFromMonitors } = await load();

  assert.strictEqual(
    componentFromMonitors([{ status: 'operational' }, { status: 'down' }]),
    'degraded',
    'la cola es durable: el trabajo se retrasa, no se pierde'
  );
  assert.strictEqual(componentFromMonitors([{ status: 'down' }, { status: 'down' }]), 'degraded');
  assert.strictEqual(
    componentFromMonitors([{ status: 'operational' }, { status: 'operational' }]),
    'operational',
    'cuando vuelve el ultimo caido, el componente se restaura solo'
  );
});

test('background_jobs existe como componente publicado y se alimenta por push', async () => {
  const { COMPONENTS, CHECKS } = await load();

  const jobs = COMPONENTS.find((c) => c.key === 'background_jobs');
  assert.strictEqual(jobs.source, 'push');
  assert.ok(!CHECKS.some((c) => c.key === 'background_jobs'), 'no se sondea desde fuera');
  assert.strictEqual(CHECKS.length, 4, 'la API (health + ready) y los dos origenes del dashboard');
});

/* ---------------------------------------------------------------- *
 * Los dos origenes del dashboard (DVK-ADMIN-2026-002)
 *
 * El requisito del equipo del dashboard, literal: los dos origenes vigilados,
 * incondicionalmente, desde un servidor y no desde un navegador, con dos
 * fallos seguidos antes de alarmar y con la alarma llegando a una persona.
 * Lo que se prueba aqui es lo que un cambio futuro puede romper en silencio.
 * ---------------------------------------------------------------- */

test('los dos origenes del dashboard se vigilan', async () => {
  const { CHECKS } = await load();

  const admin = CHECKS.find((c) => c.key === 'admin_dashboard');
  const ops = CHECKS.find((c) => c.key === 'ops_console');

  assert.ok(admin, 'admin.devitrak.net dejo de vigilarse');
  assert.ok(ops, 'ops.devitrak.net dejo de vigilarse');
  assert.strictEqual(admin.originVar, 'ADMIN_ORIGIN');
  assert.strictEqual(ops.originVar, 'OPS_ORIGIN');
});

test('vigilar no es publicar: el dashboard no sale en la pagina publica', async () => {
  const { PUBLISHED } = await load();

  const expuestos = PUBLISHED.map((c) => c.key);

  assert.ok(!expuestos.includes('admin_dashboard'), 'publicarlo cambia lo que ve un cliente, y es otra decision');
  assert.ok(!expuestos.includes('ops_console'), 'la consola interna no se anuncia a los clientes');
  assert.deepStrictEqual(expuestos, ['application', 'core_services', 'background_jobs']);
});

test('todo sondeo declara DE QUE origen es', async () => {
  const { CHECKS } = await load();

  // Sin `originVar` el Worker cae a TARGET_ORIGIN, o sea sondearia la API
  // creyendo que vigila el dashboard: verde permanente sobre lo que no mira.
  for (const check of CHECKS) {
    assert.ok(check.originVar, check.key + ' no dice su origen y acabaria sondeando la API');
  }
});

test('un 500 del dashboard es caida; un 200 no', async () => {
  const { CHECKS } = await load();
  const admin = CHECKS.find((c) => c.key === 'admin_dashboard');

  assert.strictEqual(admin.evaluate({ ok: false, status: 500 }, null), 'down', 'el 500 en frio del 2026-11-23');
  assert.strictEqual(admin.evaluate({ ok: true, status: 200 }, null), 'operational');
});

test('el dashboard pasa por el mismo freno: dos fallos seguidos antes de alarmar', async () => {
  const { nextState, FAILURES_BEFORE_DOWN } = await load();

  assert.strictEqual(FAILURES_BEFORE_DOWN, 2);

  const uno = nextState({ status: 'operational', failures: 0 }, 'down');
  assert.strictEqual(uno.changed, false, 'un 500 suelto no despierta a nadie');

  const dos = nextState({ status: uno.status, failures: uno.failures }, 'down');
  assert.strictEqual(dos.changed, true, 'el segundo si, y es el que llega a Teams');
});

test('el sondeo pide sin cache, o un CDN daria verde sobre un origen roto', async () => {
  const fuente = fs.readFileSync(
    path.resolve(__dirname, '../cloudflare/status-worker/src/index.js'),
    'utf8'
  );

  assert.match(fuente, /"cache-control":\s*"no-cache"/, 'el sondeo volveria a aceptar una copia guardada');
});

test('wrangler.toml declara los dos origenes, o el sondeo se apaga en silencio', async () => {
  // Un componente sin su variable se SALTA a proposito (para no alarmar por
  // algo sin configurar), asi que borrar una linea de wrangler.toml no rompe
  // nada visible: simplemente se deja de vigilar. Esto lo convierte en ruido.
  const toml = fs.readFileSync(
    path.resolve(__dirname, '../cloudflare/status-worker/wrangler.toml'),
    'utf8'
  );

  assert.match(toml, /^ADMIN_ORIGIN\s*=\s*"https:\/\/admin\.devitrak\.net"$/m);
  assert.match(toml, /^OPS_ORIGIN\s*=\s*"https:\/\/ops\.devitrak\.net"$/m);
});

test('lo empujado NO caduca: un sistema sano puede pasar semanas sin decir nada', async () => {
  const { publishedStatus, STALE_AFTER_MS } = await load();
  const now = Date.parse('2026-09-24T12:00:00.000Z');
  const viejo = {
    status: 'operational',
    updated_at: new Date(now - STALE_AFTER_MS * 100).toISOString(),
  };

  assert.strictEqual(publishedStatus(viejo, now, { source: 'push' }), 'operational');
  assert.strictEqual(
    publishedStatus(viejo, now, { source: 'probe' }),
    'unknown',
    'lo que se sondea cada minuto SI caduca'
  );
});

/* ---------------------------------------------------------------- *
 * La página no puede mentir en verde
 * ---------------------------------------------------------------- */

test('sin ningún dato, el titular NO es "todo operativo"', async () => {
  const { overallOf } = await load();

  const overall = overallOf([{ status: 'unknown' }, { status: 'unknown' }]);

  assert.strictEqual(overall, 'unknown', 'no tener datos no es estar bien');
});

test('un estado viejo se publica como "sin datos", no como lo que decía', async () => {
  const { publishedStatus, STALE_AFTER_MS } = await load();
  const now = Date.parse('2026-09-24T12:00:00.000Z');

  const fresco = { status: 'operational', updated_at: '2026-09-24T11:59:00.000Z' };
  const viejo = { status: 'operational', updated_at: new Date(now - STALE_AFTER_MS - 1000).toISOString() };

  assert.strictEqual(publishedStatus(fresco, now), 'operational');
  assert.strictEqual(
    publishedStatus(viejo, now),
    'unknown',
    'si el cron muere, la pagina no puede seguir diciendo que todo va bien'
  );
});

test('sin fila guardada, o con una fecha ilegible, es "sin datos"', async () => {
  const { publishedStatus } = await load();

  assert.strictEqual(publishedStatus(undefined), 'unknown');
  assert.strictEqual(publishedStatus({ status: 'operational', updated_at: 'nada' }), 'unknown');
});

test('una caída conocida manda sobre un componente sin datos', async () => {
  const { overallOf } = await load();

  assert.strictEqual(overallOf([{ status: 'down' }, { status: 'unknown' }]), 'down');
  assert.strictEqual(overallOf([{ status: 'degraded' }, { status: 'unknown' }]), 'degraded');
  assert.strictEqual(overallOf([{ status: 'operational' }, { status: 'unknown' }]), 'unknown');
  assert.strictEqual(overallOf([{ status: 'operational' }, { status: 'operational' }]), 'operational');
});

test('estando ya caído, un sondeo malo más no vuelve a anunciar nada', async () => {
  const { nextState } = await load();

  const result = nextState({ status: 'down', failures: 0 }, 'down');

  assert.strictEqual(result.changed, false, 'la alerta no se repite cada minuto mientras dure');
});

/* ---------------------------------------------------------------- *
 * Historial por monitor
 *
 * Hasta ahora `monitor_state` tenia PRIMARY KEY (monitor) y cada cambio PISABA
 * al anterior: solo quedaba el estado actual. Y `events` guarda la transicion
 * del COMPONENTE, no la de cada worker, asi que una segunda caida mientras el
 * componente ya estaba en rojo no dejaba rastro. Esto es lo que lo arregla.
 * ---------------------------------------------------------------- */

const HORA = 3600_000;
const ventana = (horas) => ({
  from: new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString(),
  to: new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + horas * HORA).toISOString(),
});

test('una caida de una hora en diez es exactamente un 90 %', async () => {
  const { uptimeFromTransitions } = await load();
  const { from, to } = ventana(10);

  const r = uptimeFromTransitions({
    from,
    to,
    initial: 'operational',
    transitions: [
      { at: new Date(Date.parse(from) + 2 * HORA).toISOString(), from_status: 'operational', to_status: 'down' },
      { at: new Date(Date.parse(from) + 3 * HORA).toISOString(), from_status: 'down', to_status: 'operational' },
    ],
  });

  assert.strictEqual(r.downMs, HORA);
  assert.strictEqual(r.incidents, 1);
  assert.strictEqual(Math.round(r.uptime * 1000) / 1000, 0.9);
});

test('sin saber como entra la ventana NO se inventa un 100 %', async () => {
  const { uptimeFromTransitions } = await load();
  const { from, to } = ventana(10);

  const r = uptimeFromTransitions({ from, to, initial: null, transitions: [] });

  assert.strictEqual(r.unknown, true);
  assert.strictEqual(r.uptime, null, 'un monitor del que no hay dato no es un monitor perfecto');
});

test('la primera transicion dice con que se entraba, si no hay estado previo', async () => {
  const { uptimeFromTransitions } = await load();
  const { from, to } = ventana(10);

  // Sin `initial`, pero la transicion declara que VENIA de down.
  const r = uptimeFromTransitions({
    from,
    to,
    transitions: [
      { at: new Date(Date.parse(from) + 1 * HORA).toISOString(), from_status: 'down', to_status: 'operational' },
    ],
  });

  assert.strictEqual(r.unknown, false);
  assert.strictEqual(r.downMs, HORA, 'la hora anterior a la recuperacion estaba caida');
});

test('una caida heredada cuenta su tiempo pero no inventa un incidente nuevo', async () => {
  const { uptimeFromTransitions } = await load();
  const { from, to } = ventana(10);

  const r = uptimeFromTransitions({
    from,
    to,
    initial: 'down',
    transitions: [
      { at: new Date(Date.parse(from) + 4 * HORA).toISOString(), from_status: 'down', to_status: 'operational' },
    ],
  });

  assert.strictEqual(r.downMs, 4 * HORA);
  assert.strictEqual(r.incidents, 0, 'empezo antes de la ventana: ya se conto en la suya');
});

test('una caida abierta al cerrar la ventana cuenta hasta el final', async () => {
  const { uptimeFromTransitions } = await load();
  const { from, to } = ventana(10);

  const r = uptimeFromTransitions({
    from,
    to,
    initial: 'operational',
    transitions: [
      { at: new Date(Date.parse(from) + 7 * HORA).toISOString(), from_status: 'operational', to_status: 'down' },
    ],
  });

  assert.strictEqual(r.downMs, 3 * HORA, 'sigue caido: no se corta en la ultima transicion');
});

test('una transicion anterior a la ventana se recorta, no se extrapola', async () => {
  const { uptimeFromTransitions } = await load();
  const { from, to } = ventana(10);

  const r = uptimeFromTransitions({
    from,
    to,
    initial: 'operational',
    transitions: [
      // Dos horas ANTES del inicio.
      { at: new Date(Date.parse(from) - 2 * HORA).toISOString(), from_status: 'operational', to_status: 'down' },
      { at: new Date(Date.parse(from) + 1 * HORA).toISOString(), from_status: 'down', to_status: 'operational' },
    ],
  });

  assert.strictEqual(r.downMs, HORA, 'solo la parte de dentro, no las dos horas de fuera');
});

test('el esquema declara monitor_events, o el historial no se guarda', async () => {
  const sql = fs.readFileSync(
    path.join(__dirname, '..', 'cloudflare', 'status-worker', 'schema.sql'),
    'utf8'
  );
  assert.ok(/CREATE TABLE IF NOT EXISTS monitor_events/.test(sql));
  assert.ok(/idx_monitor_events_monitor_at/.test(sql), 'sin indice, la consulta por monitor recorre la tabla');
});

/* ---------------------------------------------------------------- *
 * `/ingest` guarda la transicion — con una D1 de mentira
 * ---------------------------------------------------------------- */

/** D1 minima: apunta cada SQL y devuelve lo que se le diga. */
const fakeDB = ({ monitorStatus = null } = {}) => {
  const sqls = [];
  return {
    sqls,
    prepare(sql) {
      sqls.push(sql.replace(/\s+/g, ' ').trim());
      const api = {
        bind: () => api,
        run: async () => ({}),
        all: async () => ({ results: [] }),
        first: async () => {
          if (/FROM monitor_state WHERE monitor/.test(sql)) {
            return monitorStatus === null ? null : { status: monitorStatus };
          }
          return null;
        },
      };
      return api;
    },
  };
};

const postIngest = async (env, body) =>
  (await load()).default.fetch(
    new Request('https://x/ingest', {
      method: 'POST',
      headers: { 'x-status-token': 't', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env
  );

test('un cambio de estado deja fila en monitor_events', async () => {
  const DB = fakeDB({ monitorStatus: 'operational' });
  const res = await postIngest({ DB, INGEST_TOKEN: 't' }, {
    monitor: { name: 'Delete worker' },
    heartbeat: { status: 0 },
  });

  assert.strictEqual(res.status, 200);
  assert.ok(
    DB.sqls.some((s) => s.startsWith('INSERT INTO monitor_events')),
    'sin esta fila el historial por worker no existe'
  );
});

test('el MISMO estado repetido no duplica la fila', async () => {
  const DB = fakeDB({ monitorStatus: 'down' });
  await postIngest({ DB, INGEST_TOKEN: 't' }, {
    monitor: { name: 'Delete worker' },
    heartbeat: { status: 0 },
  });

  assert.ok(
    !DB.sqls.some((s) => s.startsWith('INSERT INTO monitor_events')),
    'un reintento de Kuma partiria un tramo en dos y desplazaria el calculo'
  );
});

test('el primer avistamiento de un monitor tambien se guarda', async () => {
  const DB = fakeDB({ monitorStatus: null });
  await postIngest({ DB, INGEST_TOKEN: 't' }, {
    monitor: { name: 'Email worker' },
    heartbeat: { status: 1 },
  });

  assert.ok(DB.sqls.some((s) => s.startsWith('INSERT INTO monitor_events')));
});

test('se lee el estado anterior ANTES de pisarlo', async () => {
  const DB = fakeDB({ monitorStatus: 'operational' });
  await postIngest({ DB, INGEST_TOKEN: 't' }, {
    monitor: { name: 'Delete worker' },
    heartbeat: { status: 0 },
  });

  const lee = DB.sqls.findIndex((s) => /SELECT status FROM monitor_state WHERE monitor/.test(s));
  const pisa = DB.sqls.findIndex((s) => s.startsWith('INSERT INTO monitor_state'));
  assert.ok(lee !== -1 && pisa !== -1);
  assert.ok(lee < pisa, 'al reves, el "anterior" seria el nuevo y no habria transicion nunca');
});

/* ---------------------------------------------------------------- *
 * Las dos rutas nuevas
 * ---------------------------------------------------------------- */

test('/api/history.json exige el token', async () => {
  const { default: worker } = await load();
  const res = await worker.fetch(
    new Request('https://x/api/history.json'),
    { DB: fakeDB(), INGEST_TOKEN: 't' }
  );
  assert.strictEqual(res.status, 401);
});

test('/api/history.json sin token configurado no se abre: 503', async () => {
  const { default: worker } = await load();
  const res = await worker.fetch(new Request('https://x/api/history.json'), { DB: fakeDB() });
  assert.strictEqual(res.status, 503);
});

test('/history nunca es empotrable: tiene un campo de token', async () => {
  const { default: worker } = await load();
  const res = await worker.fetch(new Request('https://x/history'), { DB: fakeDB(), INGEST_TOKEN: 't' });

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('content-security-policy'), "frame-ancestors 'none'");
  assert.strictEqual(res.headers.get('cache-control'), 'no-store');
});

test('la pagina del historial no lleva el secreto dentro', async () => {
  const { default: worker } = await load();
  const secreto = 'token-que-no-debe-salir-en-el-html';
  const res = await worker.fetch(
    new Request('https://x/history'),
    { DB: fakeDB(), INGEST_TOKEN: secreto }
  );
  const html = await res.text();

  // Es un cascaron: los datos los pide el navegador con el token que teclea el
  // usuario. Si algun dia alguien incrusta el JSON o el secreto aqui, esta
  // pagina —que se sirve SIN autenticar— pasa a filtrarlo.
  assert.ok(!html.includes(secreto), 'el secreto no puede acabar en una pagina publica');
  assert.ok(html.includes('/api/history.json'), 'los datos se piden aparte');
});
