'use strict';

/**
 * `scripts/company-data-footprint.js` — la foto de lo que hay en SQL de una
 * compañia.
 *
 * Se prueba la logica pura, que es donde estan las dos decisiones que importan:
 * que los ids no puedan ser otra cosa que enteros (se interpolan en el SQL), y
 * que una tabla que nadie ha clasificado SALTE en vez de desaparecer. En una
 * base sin una sola clave foranea, una tabla que nadie mira es exactamente como
 * se pierden datos sin enterarse.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseIds,
  planFor,
  EDGES,
  ALIAS_COMPANY,
  NO_ATRIBUIBLES,
} = require('../scripts/company-data-footprint');

/* ---------------------------------------------------------------- *
 * Los ids: lo unico que separa esto de una inyeccion
 * ---------------------------------------------------------------- */

test('acepta ids sueltos y con --ids, y quita repetidos', () => {
  assert.deepEqual(parseIds(['56', '59', '56']).ids, [56, 59]);
  assert.deepEqual(parseIds(['--ids', '56,59, 148']).ids, [56, 59, 148]);
});

test('cualquier cosa que no sea un entero se rechaza', () => {
  // `IN (...)` no admite una lista como parametro en este driver, asi que los
  // numeros se interpolan. Esta puerta es la unica defensa.
  for (const malo of ['56; DROP TABLE item_inv', '1 OR 1=1', '5.5', '-3', '0', 'abc', '56)']) {
    const r = parseIds(['--ids', malo]);
    assert.ok(r.error, `"${malo}" deberia rechazarse`);
    assert.equal(r.ids, undefined);
  }
});

test('sin compañias no se corre: un IN () vacio contaria la base entera', () => {
  assert.ok(parseIds([]).error);
  assert.ok(parseIds(['--ids', '']).error);
  assert.ok(parseIds(['--json']).error, 'una bandera no es un id');
});

/* ---------------------------------------------------------------- *
 * El plan: que mira, que no, y que avisa
 * ---------------------------------------------------------------- */

const esquema = {
  tablas: ['company_info', 'item_inv', 'event_info', 'jobs', 'staff_event', 'consumer_info', 'tabla_nueva'],
  vistas: ['all_device_leases'],
  columnas: {
    company_info: ['company_id', 'company_name'],
    item_inv: ['item_id', 'company_id'],
    event_info: ['event_id', 'company_assigned_event_id'],
    jobs: ['job_id', 'job_company_id'],
    staff_event: ['event_id', 'staff_id'],
    consumer_info: ['consumer_id', 'email'],
    tabla_nueva: ['id', 'algo'],
  },
};

test('una columna de compañia con otro nombre tambien cuenta como directa', () => {
  const { plan } = planFor(esquema);
  const ev = plan.find((p) => p.tabla === 'event_info');
  const jb = plan.find((p) => p.tabla === 'jobs');

  // Un escaneo que busque solo `company_id` se deja fuera las dos tablas de las
  // que mas cosas cuelgan.
  assert.equal(ev.modo, 'directo');
  assert.equal(ev.via, 'company_assigned_event_id');
  assert.equal(jb.via, 'job_company_id');
});

test('lo que cuelga sin columna propia entra por su camino declarado', () => {
  const { plan } = planFor(esquema);
  const se = plan.find((p) => p.tabla === 'staff_event');

  assert.equal(se.modo, 'derivado');
  assert.match(se.where('1,2'), /event_info/);
});

test('una tabla que nadie ha clasificado SALTA, no desaparece', () => {
  const { plan, sinRegla } = planFor(esquema);

  assert.ok(!plan.some((p) => p.tabla === 'tabla_nueva'));
  const nueva = sinRegla.find((s) => s.tabla === 'tabla_nueva');
  assert.ok(nueva, 'una tabla nueva tiene que aparecer en alguna parte');
  assert.equal(nueva.conocida, false, 'y marcada como sin clasificar, para que falle el script');
});

test('una no atribuible conocida se explica, no se marca como error', () => {
  const { sinRegla } = planFor(esquema);
  const ci = sinRegla.find((s) => s.tabla === 'consumer_info');

  assert.equal(ci.conocida, true);
  assert.ok(ci.motivo.length > 20, 'tiene que decir POR QUE, no solo que no se puede');
});

test('las vistas no entran en el plan: contarlas es contar dos veces', () => {
  const { plan } = planFor(esquema);
  // `all_device_leases` es una vista sobre `lease_info` y
  // `member_assigned_device_lease`. Sus filas ya se cuentan alli, y sugerir un
  // borrado sobre una vista es sugerir algo que no existe.
  assert.ok(!plan.some((p) => p.tabla === 'all_device_leases'));
});

/* ---------------------------------------------------------------- *
 * Las trampas del esquema real, fijadas para que no vuelvan
 * ---------------------------------------------------------------- */

test('consumer_attending_event se une por event_attended_id, no por event_id', () => {
  // Un JOIN por `event_id` falla con el error 1054 y, si nadie mira el error,
  // se lee como "esta compañia no tiene consumidores en eventos".
  const sql = EDGES.consumer_attending_event.where('1');
  assert.match(sql, /event_attended_id/);
  assert.ok(!/\bevent_id\s+IN/.test(sql), 'event_id no existe en esa tabla');
});

test('la asignacion a evento se cuenta por item O por evento, no solo por item', () => {
  const sql = EDGES.item_inv_assigned_event.where('1');
  assert.match(sql, /item_inv/);
  assert.match(sql, /event_info/);
  assert.match(sql, /\bOR\b/, 'un aparato de la compañia en un evento ajeno tambien es suyo');
});

test('cada camino derivado dice por que existe', () => {
  for (const [tabla, e] of Object.entries(EDGES)) {
    assert.ok(e.why && e.why.length > 20, `${tabla} necesita un motivo escrito`);
    assert.ok(e.via, `${tabla} necesita decir por donde llega`);
  }
});

test('ninguna tabla esta a la vez clasificada y declarada no atribuible', () => {
  for (const t of Object.keys(EDGES)) {
    assert.ok(!NO_ATRIBUIBLES[t], `${t} no puede ser las dos cosas`);
  }
  for (const t of Object.keys(ALIAS_COMPANY)) {
    assert.ok(!NO_ATRIBUIBLES[t], `${t} no puede ser las dos cosas`);
  }
});
