'use strict';

/**
 * `scripts/company-purge.js` — el barrido de una compañia en las dos bases.
 *
 * Se prueba lo que decide si el borrado deja datos atras EN SILENCIO, que es el
 * unico modo de fallo que importa aqui: un DELETE que no casa nada no da error,
 * informa de cero y parece que la compañia estaba limpia.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MONGO,
  MONGO_NO_ATRIBUIBLE,
  ordenMongo,
  ordenSql,
  valoresMongo,
  quePasaConElUsuario,
  filtroDe,
} = require('../scripts/company-purge');

const { EDGES, NO_ATRIBUIBLES } = require('../scripts/company-data-footprint');

/* ---------------------------------------------------------------- *
 * El orden: hijas antes que padres
 * ---------------------------------------------------------------- */

const plan = [
  { tabla: 'company_info', modo: 'directo' },
  { tabla: 'item_inv', modo: 'directo' },
  { tabla: 'event_info', modo: 'directo' },
  { tabla: 'locations', modo: 'directo' },
  { tabla: 'company_staff', modo: 'directo' },
  { tabla: 'item_inv_assigned_event', modo: 'derivado' },
  { tabla: 'staff_event', modo: 'derivado' },
  { tabla: 'staff_location_access', modo: 'derivado' },
  { tabla: 'staff_category_access', modo: 'derivado' },
];

test('toda tabla derivada se borra ANTES que sus padres', () => {
  const orden = ordenSql(plan).map((p) => p.tabla);
  const pos = (t) => orden.indexOf(t);

  // El WHERE de cada derivada es una subconsulta contra el padre. Si el padre
  // ya no tiene filas, la subconsulta sale vacia, la hija sobrevive y el DELETE
  // responde cero sin error.
  for (const [hija, padres] of [
    ['item_inv_assigned_event', ['item_inv', 'event_info']],
    ['staff_event', ['event_info']],
    ['staff_location_access', ['locations']],
    ['staff_category_access', ['company_staff']],
  ]) {
    for (const padre of padres) {
      assert.ok(pos(hija) < pos(padre), `${hija} tiene que ir antes que ${padre}`);
    }
  }
});

test('company_info se borra la ultima: es de donde cuelga todo', () => {
  const orden = ordenSql(plan).map((p) => p.tabla);
  assert.equal(orden.at(-1), 'company_info');
});

test('el orden de SQL cubre TODA tabla derivada que conoce la medida', () => {
  // Si alguien añade una arista a EDGES y se olvida de esto, el plan real la
  // traera igual: lo que se comprueba es que `ordenSql` no la deje al final.
  const conDerivadas = Object.keys(EDGES).map((t) => ({ tabla: t, modo: 'derivado' }));
  const orden = ordenSql([...conDerivadas, { tabla: 'company_info', modo: 'directo' }]);
  assert.equal(orden.at(-1).tabla, 'company_info');
  assert.ok(orden.slice(0, -1).every((p) => p.modo === 'derivado'));
});

test('en Mongo, la derivada va primero y `companies` al final', () => {
  const orden = ordenMongo();
  // `transactionauditlogs` se resuelve mirando las transacciones de la
  // compañia: si se vacia `transactions` antes, no hay por donde encontrarlas.
  assert.ok(orden.indexOf('transactionauditlogs') < orden.indexOf('transactions'));
  assert.equal(orden.at(-1), 'companies', 'companies es el ancla de los demas filtros');
});

/* ---------------------------------------------------------------- *
 * Las cuatro formas
 * ---------------------------------------------------------------- */

const aOid = (s) => ({ _bsontype: 'ObjectId', valor: s, toString: () => s });

test('el filtro lleva las CUATRO formas de la misma compañia', () => {
  const v = valoresMongo([{ id: 142, nombre: 'BEGIN_!!', oid: '68adafbcdb71eb838c6987f9' }], aOid);

  assert.ok(v.includes(142), 'id entero de SQL (verificationmembercontractleases)');
  assert.ok(v.includes('142'), 'id de SQL como texto (staffactivitylogs lo mezcla)');
  assert.ok(v.includes('BEGIN_!!'), 'nombre (adminusers, eventlogs, receiverreturnedstatuses)');
  assert.ok(v.includes('68adafbcdb71eb838c6987f9'), 'ObjectId como texto (receiverspools, transactions)');
  assert.ok(v.some((x) => x && x._bsontype === 'ObjectId'), 'ObjectId de verdad (signatures, verifications)');
});

test('una compañia sin documento en Mongo sigue aportando sus ids de SQL', () => {
  // Las que no cruzan por nombre existen solo en SQL, pero su id aparece en
  // verificationmembercontractleases.
  const v = valoresMongo([{ id: 61, nombre: 'QWE' }], aOid);
  assert.deepEqual(v, [61, '61', 'QWE']);
});

test('un oid invalido no rompe el barrido, solo no aporta esa forma', () => {
  const revienta = () => { throw new Error('oid invalido'); };
  const v = valoresMongo([{ id: 7, nombre: 'X', oid: 'no-es-un-oid' }], revienta);
  assert.deepEqual(v, [7, '7', 'X', 'no-es-un-oid']);
});

/* ---------------------------------------------------------------- *
 * Los compartidos
 * ---------------------------------------------------------------- */

test('un consumidor de VARIAS compañias no se borra: pierde la nuestra', () => {
  const r = quePasaConElUsuario(['aaa', 'bbb'], ['aaa']);
  assert.equal(r.accion, 'quitar');
  assert.deepEqual(r.quedan, ['bbb'], 'conserva la compañia que sigue viva');
});

test('si todas sus compañias se barren, el consumidor si se borra', () => {
  const r = quePasaConElUsuario(['aaa', 'bbb'], ['aaa', 'bbb']);
  assert.equal(r.accion, 'borrar');
  assert.deepEqual(r.quedan, []);
});

test('el mismo proveedor repetido en el array no salva al consumidor', () => {
  // En produccion hay documentos con ["660c...","660c..."]: el mismo id dos
  // veces. Contarlos como dos compañias distintas dejaria usuarios huerfanos.
  const r = quePasaConElUsuario(['aaa', 'aaa'], ['aaa']);
  assert.equal(r.accion, 'borrar');
});

/* ---------------------------------------------------------------- *
 * Los filtros
 * ---------------------------------------------------------------- */

const dbFalso = (porColeccion) => ({
  collection: (nombre) => ({
    find: () => ({
      project: () => ({ toArray: async () => porColeccion[nombre] || [] }),
      toArray: async () => porColeccion[nombre] || [],
    }),
  }),
});

test('jobs se busca por los DOS campos: el payload y el contexto', async () => {
  const f = await filtroDe(dbFalso({}), 'jobs', ['X']);
  assert.ok(f.$or, 'tiene que mirar payload.company_id y context.companyId');
  assert.deepEqual(f.$or.map((o) => Object.keys(o)[0]), ['payload.company_id', 'context.companyId']);
});

test('transactionauditlogs se resuelve por los ids de pago de la compañia', async () => {
  const db = dbFalso({ transactions: [{ paymentIntent: 'pi_1' }, { transaction_id: 'pi_2' }] });
  const f = await filtroDe(db, 'transactionauditlogs', ['X']);
  assert.deepEqual(f, { transaction: { $in: ['pi_1', 'pi_2'] } });
});

test('sin transacciones, transactionauditlogs no devuelve filtro ninguno', async () => {
  // Un `$in: []` tambien casaria cero, pero devolver null lo hace explicito en
  // vez de parecer un borrado que no encontro nada.
  const f = await filtroDe(dbFalso({ transactions: [] }), 'transactionauditlogs', ['X']);
  assert.equal(f, null);
});

/* ---------------------------------------------------------------- *
 * El mapa no puede contradecirse
 * ---------------------------------------------------------------- */

test('ninguna coleccion esta a la vez mapeada y declarada no atribuible', () => {
  for (const col of Object.keys(MONGO)) {
    assert.ok(!MONGO_NO_ATRIBUIBLE[col], `${col} no puede ser las dos cosas`);
  }
  for (const t of Object.keys(NO_ATRIBUIBLES)) {
    assert.ok(!MONGO[t], `${t} no puede ser las dos cosas`);
  }
});

test('cada coleccion dice por que campo ata, y la derivada de quien cuelga', () => {
  for (const [col, def] of Object.entries(MONGO)) {
    assert.ok(def.campo, `${col} necesita decir por que campo ata`);
    if (def.derivadaDe) assert.ok(MONGO[def.derivadaDe], `${col} cuelga de ${def.derivadaDe}, que no esta mapeada`);
  }
});

test('cada no atribuible explica POR QUE, no solo que no se puede', () => {
  for (const [col, motivo] of Object.entries(MONGO_NO_ATRIBUIBLE)) {
    assert.ok(motivo.length > 25, `${col} necesita un motivo escrito`);
  }
});

test('adminusers lleva aviso: borrar una cuenta de acceso no es borrar un dato', () => {
  assert.ok(MONGO.adminusers.ojo, 'tiene que avisar antes de borrar logins');
});
