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
