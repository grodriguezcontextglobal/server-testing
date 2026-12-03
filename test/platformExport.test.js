'use strict';

const test = require('node:test');
const { describe } = require('node:test');
const assert = require('node:assert/strict');
const { Readable, Writable } = require('node:stream');

const { createCsvWriter, cell } = require('../helpers/platformExportCsv');
const {
  createPlatformExportHandler,
  COLUMNS,
  RESOURCES,
  isSupportedResource,
  CHUNK_SIZE,
} = require('../queue/handlers/platformExport');
const {
  createPostPlatformExport,
  createGetPlatformExportFile,
  JOB_TYPE,
} = require('../controller/platformExport');
const {
  buildInventoryFilter,
  buildTransactionsFilter,
  buildEventsFilter,
  buildActivityFilter,
} = require('../controller/platform');

/** Respuesta de express de mentira: guarda estado y cabeceras. */
const mockResponse = () => {
  const r = {
    statusCode: null,
    body: null,
    headers: {},
    piped: null,
    destroyed: null,
    status(c) { r.statusCode = c; return r; },
    json(b) { r.body = b; return r; },
    setHeader(k, v) { r.headers[k.toLowerCase()] = v; },
    destroy(e) { r.destroyed = e; },
    on() { return r; },
    once() { return r; },
    emit() { return r; },
    end() { return r; },
    write() { return true; },
  };
  return r;
};

const collectStream = () => {
  const chunks = [];
  const s = new Writable({
    write(chunk, _enc, cb) { chunks.push(chunk.toString('utf8')); cb(); },
  });
  s.text = () => chunks.join('');
  return s;
};

// ─────────────────────────────────────────────────────────────────────────────
describe('escritor CSV', () => {
  test('entrecomilla solo lo que lo necesita y duplica las comillas internas', () => {
    assert.equal(cell('simple'), 'simple');
    assert.equal(cell('con,coma'), '"con,coma"');
    assert.equal(cell('con"comilla'), '"con""comilla"');
    assert.equal(cell('con\nsalto'), '"con\nsalto"');
    assert.equal(cell(null), '');
    assert.equal(cell(undefined), '');
  });

  test('una fecha sale en ISO UTC, no en la zona del servidor', () => {
    assert.equal(cell(new Date('2026-12-02T10:30:00.000Z')), '2026-12-02T10:30:00.000Z');
  });

  test('escribe BOM, cabecera y filas, y cuenta lo escrito', () => {
    const s = collectStream();
    const w = createCsvWriter({ stream: s, columns: ['a', 'b'] });
    w.writeRow({ a: 1, b: 'x,y' });
    w.writeRow({ a: 2 });
    const out = s.text();
    assert.ok(out.startsWith('﻿'), 'falta el BOM que Excel necesita para los acentos');
    assert.equal(out.slice(1), 'a,b\r\n1,"x,y"\r\n2,\r\n');
    assert.equal(w.rowCount, 2);
  });

  test('sin columnas o sin stream no se construye', () => {
    assert.throws(() => createCsvWriter({ stream: collectStream(), columns: [] }), TypeError);
    assert.throws(() => createCsvWriter({ stream: null, columns: ['a'] }), TypeError);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('los filtros son los MISMOS que los de la pantalla', () => {
  test('inventario: compañia que no cruza da 1=0, no "sin filtro"', () => {
    const r = buildInventoryFilter({ query: { companyId: 'noexiste' }, crosswalk: [] });
    assert.deepEqual(r.where, ['1 = 0']);
    assert.deepEqual(r.params, []);
  });

  test('inventario: estado y busqueda se acumulan', () => {
    const r = buildInventoryFilter({
      query: { companyId: 'c', status: 'assigned', search: 'ab' },
      crosswalk: [{ id: 'c', sqlId: 9 }],
    });
    assert.equal(r.where.length, 3);
    assert.deepEqual(r.params, [9, '%ab%', '%ab%', '%ab%']);
  });

  test('transacciones: acepta id y nombre, porque el campo se escribe sin validar', () => {
    const f = buildTransactionsFilter({
      query: { companyId: 'c1' },
      crosswalk: [{ id: 'c1', name: 'Acme' }],
    });
    assert.deepEqual(f.company.$in, ['c1', 'Acme']);
  });

  test('eventos: el estado se traduce a active, y sin estado no se filtra', () => {
    assert.equal(buildEventsFilter({ query: { status: 'live' } }).filter.active, true);
    assert.equal(buildEventsFilter({ query: { status: 'closed' } }).filter.active, false);
    assert.ok(!('active' in buildEventsFilter({ query: {} }).filter));
  });

  test('actividad: siempre acota por fecha', () => {
    const { filter } = buildActivityFilter({ query: {}, now: () => Date.parse('2026-12-02T00:00:00Z') });
    assert.ok(filter.timestamp.$gte instanceof Date);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('handler platform:export', () => {
  const baseDeps = (readers) => ({
    readers,
    companyCrosswalk: async () => [],
    companyIndex: () => ({}),
    uploadExport: async ({ fileName }) => ({ bucket: 'b', key: 'k/' + fileName }),
    tmpDir: require('node:os').tmpdir(),
  });

  test('un recurso que no servimos falla antes de escribir nada', async () => {
    const h = createPlatformExportHandler(baseDeps({}));
    await assert.rejects(
      () => h({ resource: 'facturas' }, { id: 'j1' }),
      /unsupported resource "facturas"/
    );
  });

  test('recorre por trozos hasta agotar y devuelve bucket y clave, sin URL', async () => {
    let llamadas = 0;
    const readers = {
      inventory: async ({ cursor }) => {
        llamadas += 1;
        if (cursor === null) {
          return { rows: Array.from({ length: CHUNK_SIZE }, (_, i) => ({ id: i })), nextCursor: 1 };
        }
        return { rows: [{ id: 'ultima' }], nextCursor: null };
      },
    };
    const h = createPlatformExportHandler(baseDeps(readers));
    const job = { id: 'j2', payload: { resource: 'inventory' }, context: { uid: 'u1' } };
    const out = await h(job.payload, job);

    assert.equal(llamadas, 2, 'deberia pedir un segundo trozo tras uno lleno');
    assert.equal(out.rowCount, CHUNK_SIZE + 1);
    assert.equal(out.bucket, 'b');
    assert.ok(out.key.endsWith('.csv'));
    assert.ok(!('url' in out), 'el resultado NO debe llevar URL prefirmada');
  });

  test('un trozo incompleto corta el bucle', async () => {
    let llamadas = 0;
    const readers = {
      events: async () => { llamadas += 1; return { rows: [{ id: 1 }], nextCursor: 'x' }; },
    };
    const h = createPlatformExportHandler(baseDeps(readers));
    await h({ resource: 'events' }, { id: 'j3' });
    assert.equal(llamadas, 1);
  });

  // REGRESION. El worker invoca `handler(job.payload, job)` (queue/worker.js:93).
  // Con la firma anterior —`handler(job)`, leyendo `job.payload`— el handler
  // recibia el payload y buscaba `payload.payload`: undefined, asi que TODO
  // recurso se leia como '' y el job moria con 'unsupported resource' aunque el
  // payload trajera uno valido. Paso a produccion porque el test de entonces
  // llamaba al handler como yo creia que se llamaba, no como lo llama el worker.
  test('se invoca como lo hace el worker: handler(job.payload, job)', async () => {
    const h = createPlatformExportHandler(baseDeps({
      inventory: async () => ({ rows: [{ id: 1 }], nextCursor: null }),
    }));
    const job = { id: 'j4', payload: { resource: 'inventory' }, context: { uid: 'u1' } };
    const out = await h(job.payload, job);   // <- exactamente la llamada del worker
    assert.equal(out.resource, 'inventory');
    assert.equal(out.rowCount, 1);
  });

  test('las columnas estan declaradas para los cuatro recursos', () => {
    assert.deepEqual(RESOURCES.sort(), ['activity', 'events', 'inventory', 'transactions']);
    for (const r of RESOURCES) assert.ok(COLUMNS[r].length > 0, r);
    assert.ok(isSupportedResource('inventory'));
    assert.ok(!isSupportedResource('otro'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('POST /api/platform/exports', () => {
  const post = (enqueueFn) => createPostPlatformExport({ enqueueFn });

  test('recurso no soportado: 400 y dice cuales si', async () => {
    const res = mockResponse();
    await post(async () => ({ id: 'x' }))({ body: { resource: 'facturas' }, uid: 'u1' }, res);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body.supported, RESOURCES);
  });

  test('formato no soportado: 400', async () => {
    const res = mockResponse();
    await post(async () => ({ id: 'x' }))(
      { body: { resource: 'inventory', format: 'pdf' }, uid: 'u1' }, res
    );
    assert.equal(res.statusCode, 400);
  });

  test('sin uid: 401, porque sin dueño el polling de /jobs/owned daria 404', async () => {
    const res = mockResponse();
    await post(async () => ({ id: 'x' }))({ body: { resource: 'inventory' } }, res);
    assert.equal(res.statusCode, 401);
  });

  test('202 con jobId, y encola con el uid del operador', async () => {
    const res = mockResponse();
    let visto = null;
    await post(async (type, payload, opts) => { visto = { type, payload, opts }; return { id: 'job-9' }; })(
      { body: { resource: 'transactions', filters: { companyId: 'c1' } }, uid: 'u7' },
      res
    );
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.jobId, 'job-9');
    assert.equal(visto.type, JOB_TYPE);
    assert.equal(visto.opts.context.uid, 'u7');
    assert.deepEqual(visto.payload.filters, { companyId: 'c1' });
  });

  test('page y limit se descartan: el export es del filtro, no de la pagina', async () => {
    const res = mockResponse();
    let visto = null;
    await post(async (_t, payload) => { visto = payload; return { id: 'j' }; })(
      { body: { resource: 'activity', filters: { page: 3, limit: 50, range: '30d' } }, uid: 'u1' },
      res
    );
    assert.deepEqual(visto.filters, { range: '30d' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('GET /api/platform/exports/:jobId/file', () => {
  const job = (over = {}) => ({
    type: JOB_TYPE,
    status: 'done',
    context: { uid: 'u1' },
    result: { bucket: 'b', key: 'k', fileName: 'platform-inventory-2026-12-02.csv' },
    ...over,
  });
  const get = (over = {}) =>
    createGetPlatformExportFile({
      findById: async () => over.job !== undefined ? over.job : job(),
      getStream: over.getStream || (async () => ({
        body: Readable.from(['a,b\r\n1,2\r\n']),
        contentType: 'text/csv; charset=utf-8',
        contentLength: 10,
      })),
    });

  test('sin uid: 401', async () => {
    const res = mockResponse();
    await get()({ params: { jobId: 'j' } }, res);
    assert.equal(res.statusCode, 401);
  });

  test('job de OTRO operador: 404, no 403 (un 403 confirmaria que existe)', async () => {
    const res = mockResponse();
    await get({ job: job({ context: { uid: 'otro' } }) })({ params: { jobId: 'j' }, uid: 'u1' }, res);
    assert.equal(res.statusCode, 404);
  });

  test('job de otro tipo: 404', async () => {
    const res = mockResponse();
    await get({ job: job({ type: 'inventory:export' }) })({ params: { jobId: 'j' }, uid: 'u1' }, res);
    assert.equal(res.statusCode, 404);
  });

  test('un jobId con forma invalida es un 404, no un 500', async () => {
    const res = mockResponse();
    const h = createGetPlatformExportFile({
      findById: async () => { throw new Error('Cast to ObjectId failed'); },
    });
    await h({ params: { jobId: '???' }, uid: 'u1' }, res);
    assert.equal(res.statusCode, 404);
  });

  test('aun corriendo: 409 y dice el estado', async () => {
    const res = mockResponse();
    await get({ job: job({ status: 'running' }) })({ params: { jobId: 'j' }, uid: 'u1' }, res);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.status, 'running');
  });

  test('sin bucket ni clave en el resultado: 410', async () => {
    const res = mockResponse();
    await get({ job: job({ result: {} }) })({ params: { jobId: 'j' }, uid: 'u1' }, res);
    assert.equal(res.statusCode, 410);
  });

  test('listo: cabeceras de descarga y sin cache', async () => {
    const res = mockResponse();
    await get()({ params: { jobId: 'j' }, uid: 'u1' }, res);
    assert.equal(res.headers['content-type'], 'text/csv; charset=utf-8');
    assert.match(res.headers['content-disposition'], /attachment; filename="platform-inventory/);
    assert.equal(res.headers['cache-control'], 'no-store');
  });
});

/**
 * El segundo fallo en produccion: el handler ensamblaba sus dependencias a
 * mano y se le olvido `CompanySubscription`, que `companyCrosswalk` lee. Todos
 * los jobs morian con "Cannot read properties of undefined (reading 'find')".
 *
 * Estas pruebas no comprueban una lista escrita a mano —eso solo mueve el
 * olvido de sitio—, sino que lo montado cubre lo que el controlador declara
 * como real. Si manana `realDeps()` gana una dependencia, llega aqui sola.
 */
describe('dependencias del handler', () => {
  const platform = require('../controller/platform');

  test('monta TODAS las dependencias reales del controlador', () => {
    // Produccion solo inyecta la subida a S3 (queue/handlers/index.js).
    const h = createPlatformExportHandler({ uploadExport: async () => ({}) });
    for (const clave of Object.keys(platform.realDeps())) {
      assert.ok(h.deps[clave], `falta la dependencia ${clave}`);
    }
  });

  test('companyCrosswalk puede correr con lo que el handler monta', async () => {
    const h = createPlatformExportHandler({ uploadExport: async () => ({}) });
    // No se toca la red, pero SOLO se sustituye lo que el handler ya monto:
    // si una dependencia falta, sigue valiendo undefined y companyCrosswalk
    // revienta, que es justo lo que paso en produccion. Escribir los stubs
    // sueltos haria pasar el test precisamente cuando falta la dependencia.
    const lectura = { find: () => ({ select: () => ({ lean: async () => [] }) }) };
    const d = { ...h.deps };
    for (const clave of ['Company', 'CompanySubscription']) {
      if (d[clave]) d[clave] = lectura;
    }
    if (d.query) d.query = async () => [[]];
    assert.ok(Array.isArray(await platform.companyCrosswalk(d)));
  });
});
