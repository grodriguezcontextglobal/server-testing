'use strict';

/**
 * Barrido de toda la data de una o varias compañias, en SQL y en Mongo.
 *
 *   node scripts/company-purge.js --ids 56,59,61          # en seco, no borra
 *   node scripts/company-purge.js --ids 56,59 --volcar    # en seco + guarda el volcado
 *   node scripts/company-purge.js --ids 56,59 --ejecutar  # borra (volcado automatico)
 *
 * POR DEFECTO NO BORRA. Hace falta `--ejecutar`, y entonces el volcado se
 * escribe SIEMPRE antes del primer DELETE: sin volcado no se borra.
 *
 * El mapa de SQL —que tabla pertenece a una compañia y por que camino— sale de
 * `company-data-footprint.js`, que es la herramienta de medida. Esto solo añade
 * el borrado, para que las dos no puedan discrepar sobre lo que hay.
 *
 * LO QUE ESTA HERRAMIENTA SABE Y UN BARRIDO A MANO NO:
 *
 * 1. EL ORDEN. Las tablas derivadas (`item_inv_assigned_event`, `staff_event`,
 *    `staff_category_access`...) se filtran con una subconsulta contra sus
 *    padres. Borrando los padres primero, la subconsulta sale vacia, las hijas
 *    sobreviven y el DELETE responde cero SIN ERROR. Van primero, siempre.
 *
 * 2. LAS CUATRO FORMAS. En Mongo "la compañia" se guarda de cuatro maneras
 *    segun la coleccion: ObjectId, ObjectId como texto, nombre, e id entero de
 *    SQL — y `staffactivitylogs` mezcla varias en la MISMA columna. Un tipo
 *    equivocado casa cero documentos y `deleteMany` informa de exito. El filtro
 *    lleva las cuatro formas a la vez.
 *
 * 3. LOS COMPARTIDOS. `users.company_providers` es un array: un consumidor
 *    puede pertenecer a varias compañias. Si le quedan otras, se le quita la
 *    nuestra del array en vez de borrarlo.
 *
 * 4. EL NOMBRE COMO UNICO PUENTE. Las dos bases no comparten identificador
 *    (ver `company-link-audit.js`): se cruzan por igualdad exacta del nombre.
 *    Si un nombre apunta a mas de una compañia en Mongo, esto se para.
 *
 * LO QUE NO BORRA, y lo dice al terminar: los clientes de Stripe (`cus_...`)
 * siguen vivos en la cuenta de Stripe. Eso es estado externo.
 */

const fs = require('node:fs');
const path = require('node:path');

const { parseIds, planFor, NO_ATRIBUIBLES } = require('./company-data-footprint');

/* ─── Mongo: donde vive la compañia en cada coleccion ────────────────────── */

// `forma` es documentacion de lo que se encontro en produccion el 2026-12-04;
// el filtro real lleva todas las formas a la vez, asi que una columna que
// cambie de forma no deja documentos atras en silencio.
const MONGO = {
  companies:                          { campo: '_id', forma: 'ObjectId', ancla: true },
  adminusers:                         { campo: 'company', forma: 'nombre', ojo: 'es una CUENTA DE ACCESO, no un dato: comprueba antes que la persona no pertenezca tambien a otra compañia' },
  cashreports:                        { campo: 'company', forma: 'oid-texto' },
  documents:                          { campo: 'company_id', forma: 'oid-texto' },
  eventlogs:                          { campo: 'company', forma: 'nombre' },
  events:                             { campo: 'company_id', forma: 'oid-texto' },
  eventsignatures:                    { campo: 'company_id', forma: 'ObjectId' },
  folders:                            { campo: 'company_id', forma: 'ObjectId' },
  images:                             { campo: 'company', forma: 'oid-texto' },
  jobs:                               { campo: 'payload.company_id', campoAlt: 'context.companyId', forma: 'nombre u oid' },
  posts:                              { campo: 'company_id', forma: 'oid-texto' },
  providercompanies:                  { campo: 'companyName', forma: 'nombre' },
  receiverreturnedstatuses:           { campo: 'provider', forma: 'nombre' },
  receivers:                          { campo: 'company', forma: 'oid-texto' },
  receiverspools:                     { campo: 'company', forma: 'oid-texto' },
  signatureconsumers:                 { campo: 'company_id', forma: 'ObjectId' },
  signatures:                         { campo: 'company_id', forma: 'ObjectId' },
  staffactivitylogs:                  { campo: 'company_id', forma: 'MEZCLADA: ObjectId y id de SQL como texto en la misma columna' },
  stripecompanies:                    { campo: 'companyName', forma: 'nombre' },
  stripetransactions:                 { campo: 'company', forma: 'oid-texto' },
  subscriptions:                      { campo: 'company', forma: 'nombre' },
  transactions:                       { campo: 'company', forma: 'oid-texto' },
  users:                              { campo: 'company_providers', forma: 'array de oid-texto', array: true },
  verificationconsumercontractleases: { campo: 'company_id', forma: 'ObjectId' },
  verificationmembercontractleases:   { campo: 'company_id', forma: 'id entero de SQL' },
  verifications:                      { campo: 'company_id', forma: 'ObjectId' },
  // Derivada: no tiene compañia. Cuelga del id de pago de la transaccion, asi
  // que se resuelve ANTES de que `transactions` se vacie.
  transactionauditlogs:               { campo: 'transaction', derivadaDe: 'transactions', forma: 'id de pago (pi_...)' },
};

const MONGO_NO_ATRIBUIBLE = {
  stripecustomers:
    'No hay puente con compañia: ninguno de sus `stripeid` cruza con `stripe_info` (0 de 233 el 2026-12-04). ' +
    'Son consumidores, personas que pagaron, no cuentas de facturacion de clientes.',
  cspreports: 'Informes del navegador. No llevan compañia.',
  errorlogs: 'Errores del servidor. No llevan compañia.',
  devitrakapps: 'Configuracion del producto.',
  stripewebhookevents: 'Eventos de Stripe en crudo, indexados por el id de Stripe.',
};

/**
 * Las colecciones en el orden en que hay que vaciarlas: las derivadas primero
 * —necesitan a sus padres vivos para resolverse— y `companies` al final, que es
 * de donde salen los identificadores de todo lo demas.
 */
const ordenMongo = (mapa = MONGO) => {
  const peso = (c) => (mapa[c].derivadaDe ? 0 : mapa[c].ancla ? 2 : 1);
  return Object.keys(mapa).sort((a, b) => peso(a) - peso(b) || a.localeCompare(b));
};

/**
 * Las tablas de SQL en el orden en que hay que vaciarlas: derivadas primero,
 * `company_info` al final.
 */
const ordenSql = (plan) => {
  const peso = (p) => (p.modo === 'derivado' ? 0 : p.tabla === 'company_info' ? 2 : 1);
  return [...plan].sort((a, b) => peso(a) - peso(b) || a.tabla.localeCompare(b.tabla));
};

/**
 * Todas las formas en que una compañia puede aparecer en Mongo, en una sola
 * lista. Es lo que hace al filtro inmune a la columna mezclada.
 *
 * @param {{id:number, nombre?:string, oid?:string}[]} companias
 * @param {(s:string)=>any} aObjectId  inyectado para poder probarlo sin driver
 */
const valoresMongo = (companias, aObjectId) => {
  const v = [];
  for (const c of companias) {
    v.push(c.id, String(c.id));
    if (c.nombre) v.push(c.nombre);
    if (c.oid) {
      v.push(c.oid);
      try { v.push(aObjectId(c.oid)); } catch { /* un oid invalido no aporta forma */ }
    }
  }
  return v;
};

/**
 * Que hacer con un consumidor que pertenece a varias compañias. Si le queda
 * alguna fuera del barrido, se le quita la nuestra: borrarlo seria quitarle el
 * acceso a una compañia que sigue viva.
 *
 * @returns {{ accion: 'borrar' | 'quitar', quedan: string[] }}
 */
const quePasaConElUsuario = (providers, objetivo) => {
  const lista = Array.isArray(providers) ? providers : [providers];
  const fuera = new Set(objetivo.map(String));
  const quedan = [...new Set(lista.map(String))].filter((p) => !fuera.has(p));
  return quedan.length ? { accion: 'quitar', quedan } : { accion: 'borrar', quedan: [] };
};

/** El filtro de una coleccion, resolviendo antes las derivadas. */
const filtroDe = async (db, col, vals) => {
  const def = MONGO[col];
  if (def.derivadaDe) {
    const padres = await db.collection(def.derivadaDe)
      .find({ [MONGO[def.derivadaDe].campo]: { $in: vals } })
      .project({ paymentIntent: 1, transaction_id: 1 })
      .toArray();
    const ids = padres.flatMap((t) => [t.paymentIntent, t.transaction_id]).filter(Boolean);
    return ids.length ? { [def.campo]: { $in: ids } } : null;
  }
  if (def.campoAlt) {
    return { $or: [{ [def.campo]: { $in: vals } }, { [def.campoAlt]: { $in: vals } }] };
  }
  return { [def.campo]: { $in: vals } };
};

module.exports = {
  MONGO,
  MONGO_NO_ATRIBUIBLE,
  ordenMongo,
  ordenSql,
  valoresMongo,
  quePasaConElUsuario,
  filtroDe,
};

/* ─── Ejecucion ──────────────────────────────────────────────────────────── */

if (require.main === module) main();

async function main() {
  const argv = process.argv.slice(2);
  const banderas = new Set(['--ejecutar', '--volcar']);
  const { ids, error } = parseIds(argv.filter((a) => !banderas.has(a)));
  if (error) {
    console.error('error: ' + error);
    console.error('uso: node scripts/company-purge.js --ids 56,59 [--volcar] [--ejecutar]');
    process.exit(2);
  }
  const ejecutar = argv.includes('--ejecutar');
  const volcar = ejecutar || argv.includes('--volcar');
  const n = ids.join(',');

  require('dotenv').config({ quiet: true });
  const mongoose = require('mongoose');
  const { ObjectId } = require('mongodb');
  const { dbConnection } = require('../database/config');
  const sql = require('../mysql/database/config')();

  /* 1 ─ Quienes son, en las dos bases */
  const [[{ esquema }]] = await sql.query('SELECT DATABASE() AS esquema');
  const [filasComp] = await sql.query(
    `SELECT company_id, company_name FROM company_info WHERE company_id IN (${n})`
  );
  await dbConnection();
  const db = mongoose.connection.db;
  const docsComp = await db.collection('companies').find({}).project({ company_name: 1 }).toArray();

  const norm = (s) => String(s || '').trim().toLowerCase();
  const companias = ids.map((id) => {
    const fila = filasComp.find((r) => Number(r.company_id) === id);
    const nombre = fila ? String(fila.company_name) : undefined;
    const coinc = nombre ? docsComp.filter((d) => norm(d.company_name) === norm(nombre)) : [];
    return {
      id,
      nombre,
      oid: coinc.length === 1 ? String(coinc[0]._id) : undefined,
      ambiguo: coinc.length > 1,
    };
  });

  console.log(ejecutar ? '*** BARRIDO EN FIRME ***' : '--- EN SECO: no se borra nada ---');
  console.log(`SQL: ${esquema}   ·   Mongo: ${db.databaseName}`);
  console.log('');
  for (const c of companias) {
    const estado = c.ambiguo
      ? 'NOMBRE AMBIGUO EN MONGO'
      : (c.oid || 'sin documento en Mongo');
    console.log(`  ${String(c.id).padStart(4)}  ${(c.nombre || '(no existe en company_info)').padEnd(30)} ${estado}`);
  }
  if (companias.some((c) => c.ambiguo)) {
    console.error('');
    console.error('Un nombre apunta a mas de una compañia en Mongo. Sin desempate no se barre nada.');
    process.exit(3);
  }

  /* 2 ─ El plan de SQL, reutilizando el mapa de la herramienta de medida */
  const [ts] = await sql.query(
    'SELECT TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ?', [esquema]
  );
  const [cs] = await sql.query(
    'SELECT TABLE_NAME, COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ?', [esquema]
  );
  const columnas = {};
  for (const c of cs) (columnas[c.TABLE_NAME] ||= []).push(c.COLUMN_NAME);
  const { plan, sinRegla } = planFor({
    tablas: ts.filter((r) => r.TABLE_TYPE === 'BASE TABLE').map((r) => r.TABLE_NAME).sort(),
    vistas: ts.filter((r) => r.TABLE_TYPE !== 'BASE TABLE').map((r) => r.TABLE_NAME).sort(),
    columnas,
  });

  // Una tabla que nadie ha clasificado para antes del barrido. En una base sin
  // claves foraneas, borrar con un mapa incompleto es dejar huerfanos a ciegas.
  const desconocidas = sinRegla.filter((s) => !s.conocida);
  if (desconocidas.length) {
    console.error('');
    console.error('TABLAS SIN CLASIFICAR — no se barre hasta saber que son:');
    for (const d of desconocidas) console.error('  ' + d.tabla);
    process.exit(4);
  }

  const vals = valoresMongo(companias, (s) => new ObjectId(s));
  const ordenT = ordenSql(plan);
  const ordenC = ordenMongo();

  /* 3 ─ El volcado, antes de tocar nada */
  let destino = null;
  if (volcar) {
    const volcado = { generado: new Date().toISOString(), esquema, ids, companias, sql: {}, mongo: {} };
    for (const p of ordenT) {
      const [filas] = await sql.query(`SELECT * FROM \`${p.tabla}\` WHERE ${p.where(n)}`);
      if (filas.length) volcado.sql[p.tabla] = { via: p.via, modo: p.modo, where: p.where(n), filas };
    }
    for (const col of ordenC) {
      const filtro = await filtroDe(db, col, vals);
      if (!filtro) continue;
      const docs = await db.collection(col).find(filtro).toArray();
      if (docs.length) volcado.mongo[col] = { campo: MONGO[col].campo, docs };
    }
    const sello = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    destino = path.resolve(__dirname, '..', 'logs', `company-purge-backup-${sello}.json`);
    fs.writeFileSync(destino, JSON.stringify(volcado, null, 1), 'utf8');
    console.log('');
    console.log(`volcado: ${destino}  (${(fs.statSync(destino).size / 1024).toFixed(1)} KB)`);
  }
  if (ejecutar && !destino) {
    console.error('sin volcado no se borra');
    process.exit(5);
  }

  /* 4 ─ SQL: hijas primero */
  console.log('');
  console.log('=== SQL ===');
  let totalSql = 0;
  for (const p of ordenT) {
    const where = p.where(n);
    let antes;
    try {
      const [[r]] = await sql.query(`SELECT COUNT(*) AS n FROM \`${p.tabla}\` WHERE ${where}`);
      antes = Number(r.n);
    } catch (e) {
      // Un fallo al contar se REPORTA. Un cero inventado aqui es una tabla que
      // se queda sin barrer y nadie se entera.
      console.log('  ' + p.tabla.padEnd(30) + ' NO SE PUDO CONTAR: ' + e.message + '  (NO es cero)');
      continue;
    }
    if (!antes) continue;
    if (!ejecutar) {
      console.log('  ' + p.tabla.padEnd(30) + String(antes).padStart(7) + '  se borrarian   ' + p.modo);
      totalSql += antes;
      continue;
    }
    const [r] = await sql.query(`DELETE FROM \`${p.tabla}\` WHERE ${where}`);
    const aviso = r.affectedRows === antes ? '' : '   <-- CONTADAS Y BORRADAS NO COINCIDEN';
    console.log('  ' + p.tabla.padEnd(30) + String(r.affectedRows).padStart(7) + '  borradas de ' + antes + aviso);
    totalSql += r.affectedRows;
  }

  /* 5 ─ Mongo: derivadas primero, `companies` al final */
  console.log('');
  console.log('=== MONGO ===');
  let totalMongo = 0;
  let conservados = 0;
  for (const col of ordenC) {
    const def = MONGO[col];

    if (def.array) {
      // Un consumidor de varias compañias no se borra: pierde la nuestra.
      const docs = await db.collection(col).find({ [def.campo]: { $in: vals } }).toArray();
      if (!docs.length) continue;
      const reparto = docs.map((d) => ({ d, ...quePasaConElUsuario(d[def.campo], vals) }));
      const aBorrar = reparto.filter((r) => r.accion === 'borrar');
      const aQuitar = reparto.filter((r) => r.accion === 'quitar');
      conservados += aQuitar.length;
      if (!ejecutar) {
        console.log('  ' + col.padEnd(34) + String(docs.length).padStart(6) +
          `  ->  ${aBorrar.length} se borrarian, ${aQuitar.length} solo pierden esta compañia`);
        totalMongo += aBorrar.length;
        continue;
      }
      for (const { d } of aBorrar) await db.collection(col).deleteOne({ _id: d._id });
      for (const { d, quedan } of aQuitar) {
        await db.collection(col).updateOne({ _id: d._id }, { $set: { [def.campo]: quedan } });
      }
      console.log('  ' + col.padEnd(34) + String(aBorrar.length).padStart(6) +
        `  borrados, ${aQuitar.length} conservados sin esta compañia`);
      totalMongo += aBorrar.length;
      continue;
    }

    const filtro = await filtroDe(db, col, vals);
    if (!filtro) continue;
    const antes = await db.collection(col).countDocuments(filtro);
    if (!antes) continue;
    if (!ejecutar) {
      console.log('  ' + col.padEnd(34) + String(antes).padStart(6) + '  se borrarian   ' + (def.forma || ''));
      if (def.ojo) console.log('      OJO: ' + def.ojo);
      totalMongo += antes;
      continue;
    }
    const r = await db.collection(col).deleteMany(filtro);
    console.log('  ' + col.padEnd(34) + String(r.deletedCount).padStart(6) + '  borrados de ' + antes);
    totalMongo += r.deletedCount;
  }

  /* 6 ─ Lo que no se va */
  console.log('');
  let stripes = [];
  try {
    const [filas] = await sql.query(
      `SELECT stripe_id FROM stripe_info WHERE company_id IN (${n}) AND stripe_id IS NOT NULL`
    );
    stripes = filas;
  } catch { /* la tabla ya puede estar vacia tras el barrido */ }
  if (stripes.length) {
    console.log('SIGUEN VIVOS EN STRIPE, esto no los toca:');
    console.log('  ' + stripes.map((r) => r.stripe_id).join(', '));
  }
  console.log('NO ATRIBUIBLE A UNA COMPAÑIA, se queda donde esta:');
  for (const [t, motivo] of Object.entries({ ...NO_ATRIBUIBLES, ...MONGO_NO_ATRIBUIBLE })) {
    console.log('  ' + t.padEnd(34) + motivo.slice(0, 100));
  }

  console.log('');
  console.log(`SQL: ${totalSql}   ·   MONGO: ${totalMongo}` +
    (conservados ? `   (+${conservados} compartidos, conservados)` : ''));
  if (!ejecutar) console.log('nada de esto se ha borrado: falta --ejecutar');
  process.exit(0);
}
