/**
 * platform:export — export CSV de una lista del console de plataforma.
 *
 * Contrato async completo (202 + jobId), el mismo que inventory:export y
 * document:upload-pdf: el cliente hace polling de GET /api/jobs/owned/:jobId y,
 * al llegar a `done`, descarga por GET /api/platform/exports/:jobId/file.
 *
 * A DIFERENCIA de inventory:export, el resultado NO lleva una URL prefirmada.
 * El fichero cruza compañias, asi que un enlace seria un fichero de datos de
 * varios clientes alcanzable por quien lo tenga, desde una sesion que nunca
 * paso la puerta del console. El resultado lleva { bucket, key } y la descarga
 * va por ruta autenticada. Es lo que pidio el dashboard y la razon que dio.
 *
 * EL CONJUNTO EXPORTADO ES EL DE LA PANTALLA. Los filtros no se reimplementan
 * aqui: se piden a los mismos constructores que usan los GET paginados
 * (buildInventoryFilter y compania, en controller/platform.js). Si se copiaran,
 * un cambio en la pantalla dejaria al export devolviendo otro conjunto y nadie
 * lo notaria hasta comparar fila a fila.
 *
 * EL ORDEN NO es el de la pantalla, y es deliberado. Se recorre por keyset
 * descendente sobre la clave primaria (`item_id` en SQL, `_id` en Mongo), que
 * es estable y esta indexado. Ordenar por el campo de la pantalla
 * (`created_at`, `timestamp`) obligaria a `skip` profundo, que crece en coste
 * con cada trozo. El CONJUNTO de filas es identico, que es lo que un export
 * promete; lo que cambia es en que orden salen.
 */
const fs = require('fs/promises');
const fsSync = require('fs');
const os = require('os');
const path = require('path');

const { createCsvWriter } = require('../../helpers/platformExportCsv');

const CHUNK_SIZE = 1000;

// Tope duro. Por encima, el job falla con un mensaje que dice que hay que
// filtrar mas, en vez de tragarse media base de datos en un fichero que nadie
// va a abrir. Mismo criterio que MAX_EXPORT_ROWS en inventory:export.
const MAX_EXPORT_ROWS = 200000;

/** Columnas por recurso: las claves que devuelven los mapeadores del console. */
const COLUMNS = {
  inventory: ['id', 'companyId', 'companyName', 'serial', 'deviceName', 'category', 'location', 'status'],
  transactions: ['id', 'companyId', 'companyName', 'companyRef', 'createdAt', 'consumerName', 'eventName', 'eventId', 'type', 'amountCents', 'status', 'currency'],
  events: ['id', 'companyId', 'companyName', 'name', 'status', 'startsAt', 'endsAt', 'devicesAssigned', 'devicesNotReturned', 'revenueCents'],
  activity: ['id', 'companyId', 'companyName', 'at', 'actorName', 'summary', 'category', 'action', 'targetModel'],
};

const RESOURCES = Object.keys(COLUMNS);
const isSupportedResource = (r) => RESOURCES.includes(String(r));

/**
 * Lectores por trozos. Cada uno recibe el cursor del trozo anterior (null en el
 * primero) y devuelve { rows, nextCursor }. `rows` ya viene mapeada a la misma
 * forma que la pantalla.
 */
const buildReaders = (d) => ({
  inventory: async ({ query, crosswalk, index, cursor }) => {
    const { where, params } = d.buildInventoryFilter({ query, crosswalk });
    const all = [...where];
    const vals = [...params];
    if (cursor) { all.push('i.item_id < ?'); vals.push(cursor); }
    const clause = all.length ? `WHERE ${all.join(' AND ')}` : '';
    const [rows] = await d.query(
      'SELECT i.item_id, i.serial_number, i.item_group, i.category_name, i.location, ' +
        'i.warehouse, i.ownership, i.company_id, c.company_name ' +
        `FROM item_inv i LEFT JOIN company_info c ON c.company_id = i.company_id ${clause} ` +
        `ORDER BY i.item_id DESC LIMIT ${CHUNK_SIZE}`,
      vals
    );
    return {
      rows: rows.map((row) => d.inventoryRow({ row, company: d.resolveCompany(row.company_name, index) })),
      nextCursor: rows.length ? rows[rows.length - 1].item_id : null,
    };
  },

  transactions: async ({ query, crosswalk, index, cursor }) => {
    const filter = { ...d.buildTransactionsFilter({ query, crosswalk }) };
    if (cursor) filter._id = { $lt: cursor };
    const docs = await d.Transaction.find(filter).sort({ _id: -1 }).limit(CHUNK_SIZE).lean();
    return {
      rows: docs.map((doc) => d.transactionRow({ doc, company: d.resolveCompany(doc.company, index) })),
      nextCursor: docs.length ? docs[docs.length - 1]._id : null,
    };
  },

  events: async ({ query, index, cursor }) => {
    const { filter } = d.buildEventsFilter({ query });
    const q = { ...filter };
    if (cursor) q._id = { $lt: cursor };
    const docs = await d.Event.find(q).sort({ _id: -1 }).limit(CHUNK_SIZE).lean();
    return {
      rows: docs.map((doc) => d.eventRow({ doc, company: d.resolveCompany(doc.company_id, index) })),
      nextCursor: docs.length ? docs[docs.length - 1]._id : null,
    };
  },

  activity: async ({ query, index, cursor }) => {
    const { filter } = d.buildActivityFilter({ query });
    const q = { ...filter };
    if (cursor) q._id = { $lt: cursor };
    const docs = await d.StaffActivityLog.find(q).sort({ _id: -1 }).limit(CHUNK_SIZE).lean();
    return {
      rows: docs.map((doc) => d.activityRow({ doc, company: d.resolveCompany(doc.company_id, index) })),
      nextCursor: docs.length ? docs[docs.length - 1]._id : null,
    };
  },
});

const buildFileName = (resource, now = Date.now) =>
  `platform-${resource}-${new Date(now()).toISOString().slice(0, 10)}.csv`;

/**
 * @param {object} deps  Todo inyectable: los tests no tocan S3 ni las bases.
 */
const createPlatformExportHandler = (deps = {}) => {
  const platform = deps.platform || require('../../controller/platform');
  const console_ = deps.console || require('../../helpers/platformConsole');

  // Las dependencias parten de las REALES del controlador, y solo se
  // sobrescriben las que el llamante quiera. Ensamblarlas a mano aqui ya costo
  // un bug en produccion: faltaba CompanySubscription, que companyCrosswalk
  // necesita, asi que todos los jobs morian con
  // "Cannot read properties of undefined (reading 'find')".
  // Partiendo de realDeps(), una dependencia nueva del controlador llega aqui
  // sola y no hay forma de olvidarse de ninguna.
  const d = {
    ...platform.realDeps(),
    ...deps,
    companyCrosswalk: deps.companyCrosswalk || platform.companyCrosswalk,
    companyIndex: deps.companyIndex || console_.companyIndex,
    resolveCompany: deps.resolveCompany || console_.resolveCompany,
    inventoryRow: console_.inventoryRow,
    transactionRow: console_.transactionRow,
    eventRow: console_.eventRow,
    activityRow: console_.activityRow,
    buildInventoryFilter: platform.buildInventoryFilter,
    buildTransactionsFilter: platform.buildTransactionsFilter,
    buildEventsFilter: platform.buildEventsFilter,
    buildActivityFilter: platform.buildActivityFilter,
  };
  const readers = deps.readers || buildReaders(d);
  const uploadExport = deps.uploadExport;
  const now = deps.now || Date.now;
  const tmpDir = deps.tmpDir || os.tmpdir();

  // FIRMA: el worker llama `handler(job.payload, job)` (queue/worker.js:93), no
  // `handler(job)`. Recibir el job entero aqui hacia que `payload.payload` fuera
  // undefined y todo recurso se leyera como "": el job moria con "unsupported
  // resource" aunque el payload trajera uno valido.
  const handler = async function platformExportHandler(payload = {}, job = {}) {
    const resource = String(payload?.resource || '');
    if (!isSupportedResource(resource)) {
      // Un recurso que no servimos falla aqui y no a medio fichero. El mensaje
      // nombra los que si, porque el operador no puede adivinarlos.
      throw new Error(`platform:export: unsupported resource "${resource}" (supported: ${RESOURCES.join(', ')})`);
    }

    const query = payload?.filters || {};
    const crosswalk = await d.companyCrosswalk(d);
    const index = d.companyIndex(crosswalk);

    const fileName = buildFileName(resource, now);
    const filePath = path.join(tmpDir, `${job?.id || 'job'}-${fileName}`);
    const stream = fsSync.createWriteStream(filePath, { encoding: 'utf8' });
    const csv = createCsvWriter({ stream, columns: COLUMNS[resource] });

    try {
      let cursor = null;
      for (;;) {
        const { rows, nextCursor } = await readers[resource]({ query, crosswalk, index, cursor });
        for (const row of rows) csv.writeRow(row);
        if (csv.rowCount > MAX_EXPORT_ROWS) {
          throw new Error(
            `platform:export: the filtered set exceeds ${MAX_EXPORT_ROWS} rows; narrow the filters before exporting`
          );
        }
        if (!nextCursor || rows.length < CHUNK_SIZE) break;
        cursor = nextCursor;
      }

      await new Promise((resolve, reject) => {
        stream.end((err) => (err ? reject(err) : resolve()));
      });

      const { bucket, key } = await uploadExport({
        filePath,
        fileName,
        operatorUid: job?.context?.uid,
      });

      // Sin URL: la descarga va por /api/platform/exports/:jobId/file.
      return { resource, rowCount: csv.rowCount, fileName, bucket, key };
    } finally {
      // El temporal se borra pase lo que pase, tambien si el job fallo a mitad.
      stream.destroy();
      await fs.unlink(filePath).catch(() => {});
    }
  };

  // Las dependencias montadas quedan visibles para que un test pueda
  // comprobar que no falta ninguna de las que companyCrosswalk necesita.
  handler.deps = d;
  return handler;
};

module.exports = {
  createPlatformExportHandler,
  COLUMNS,
  RESOURCES,
  isSupportedResource,
  buildFileName,
  CHUNK_SIZE,
  MAX_EXPORT_ROWS,
};
