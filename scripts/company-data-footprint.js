'use strict';

/**
 * TODO lo que hay en SQL de una o varias compañias — SOLO LECTURA.
 *
 *   node scripts/company-data-footprint.js 56 59 148
 *   node scripts/company-data-footprint.js --ids 56,59,148 --json
 *   node scripts/company-data-footprint.js --ids 148 --sql
 *
 * POR QUE EXISTE. En `devitrak_db` no hay NI UNA clave foranea declarada
 * (comprobado el 2026-12-03: `KEY_COLUMN_USAGE` con `REFERENCED_TABLE_NAME`
 * devuelve cero filas). Eso significa dos cosas, y las dos muerden:
 *
 *   1. Nada arrastra lo que cuelga. Un `DELETE` sobre `item_inv` deja sus filas
 *      de `item_inv_assigned_event` vivas, apuntando a un item que ya no
 *      existe, y la base no protesta.
 *   2. Nada declara el camino. No se puede preguntarle al motor "que depende de
 *      esta compañia": hay que saberlo, y por eso esta escrito abajo.
 *
 * Asi que esto NO es un `DELETE` disfrazado ni su preludio obligatorio: es la
 * foto que hace falta antes de decidir nada —borrar, migrar, facturar o
 * auditar—, y el unico sitio donde el grafo de dependencias esta escrito.
 *
 * LO QUE NO HACE, a proposito:
 *
 *   - No escribe. Ni una sentencia que no sea `SELECT`.
 *   - No toca Mongo. Las compañias viven en las DOS bases y se cruzan por
 *     igualdad de nombre (ver `scripts/company-link-audit.js`); aqui solo sale
 *     SQL, asi que un recuento de cero aqui no significa que la compañia no
 *     tenga datos.
 *   - No adivina. Una tabla sin camino conocido hasta una compañia se declara
 *     como NO ATRIBUIBLE y se dice por que. Decir "0 filas" de algo que no se
 *     sabe mirar seria mentir con un numero, que es la peor forma de mentir.
 *
 * CUIDADO CON LA SALIDA: lleva nombres de compañias cliente y conteos de su
 * inventario, su personal y sus miembros. Es material de cliente. Nunca imprime
 * datos de personas.
 */

/* ------------------------------------------------------------------ *
 * El grafo de dependencias, escrito a mano porque la base no lo declara
 *
 * Cada entrada dice COMO se llega desde una compañia hasta esa tabla, en SQL, y
 * POR QUE ese es el camino. Si mañana cambia el esquema, lo que falla es una
 * fila de esta tabla y el script lo dice por su nombre — que es justo lo que no
 * hace una lista de tablas escrita a mano en un `DELETE`.
 * ------------------------------------------------------------------ */

/**
 * Columnas que SON el id de compañia, con otro nombre. Un escaneo que busque
 * solo `company_id` se deja `event_info` y `jobs` fuera, y esas dos son
 * precisamente las que mas cuelgan de ellas.
 */
const ALIAS_COMPANY = {
  event_info: 'company_assigned_event_id',
  jobs: 'job_company_id',
};

/** `n` entra ya validado como lista de enteros (ver `parseIds`). */
const EDGES = {
  // ── Por el item ──────────────────────────────────────────────────
  item_inv_assigned_event: {
    via: 'item_inv.item_id + event_info.event_id',
    why: 'La asignacion de un aparato a un evento cuelga de los DOS. Se cuenta por union: un aparato de la compañia en un evento ajeno tambien es suyo.',
    where: (n) =>
      `item_id IN (SELECT item_id FROM item_inv WHERE company_id IN (${n}))
       OR event_id IN (SELECT event_id FROM event_info WHERE company_assigned_event_id IN (${n}))`,
  },
  record_event: {
    via: 'item_inv.item_id',
    why: 'Historial de un aparato. No tiene compañia propia.',
    where: (n) => `item_id IN (SELECT item_id FROM item_inv WHERE company_id IN (${n}))`,
  },
  device_activity_event: {
    via: 'item_inv.item_id',
    why: 'Actividad de un aparato. No tiene compañia propia.',
    where: (n) => `item_id IN (SELECT item_id FROM item_inv WHERE company_id IN (${n}))`,
  },

  // ── Por el evento ────────────────────────────────────────────────
  staff_event: {
    via: 'event_info.event_id',
    why: 'Quien atiende un evento. El evento pone la compañia.',
    where: (n) =>
      `event_id IN (SELECT event_id FROM event_info WHERE company_assigned_event_id IN (${n}))`,
  },
  consumer_attending_event: {
    via: 'event_info.event_id',
    why: 'OJO: la columna se llama `event_attended_id`, no `event_id`. Un JOIN por `event_id` falla con 1054 y es facil leerlo como "no hay datos".',
    where: (n) =>
      `event_attended_id IN (SELECT event_id FROM event_info WHERE company_assigned_event_id IN (${n}))`,
  },

  // ── Por la ubicacion ─────────────────────────────────────────────
  staff_location_access: {
    via: 'locations.location_id',
    why: 'Permiso de una persona sobre una ubicacion de la compañia.',
    where: (n) =>
      `location_id IN (SELECT location_id FROM locations WHERE company_id IN (${n}))`,
  },

  // ── Por la ficha de staff de la compañia ─────────────────────────
  staff_category_access: {
    via: 'company_staff.id',
    why: 'Permiso por categoria, colgado de la ficha de staff, que si tiene compañia.',
    where: (n) =>
      `company_staff_id IN (SELECT id FROM company_staff WHERE company_id IN (${n}))`,
  },

  // ── Por el miembro ───────────────────────────────────────────────
  // `student_guardian` y `member_assigned_device_lease` YA tienen company_id,
  // asi que entran por la via directa. No se repiten aqui.
};

/**
 * Tablas que NO se pueden atribuir a una compañia, y el motivo. Estan aqui, y
 * no fuera del script, para que la respuesta sea "no se sabe" y no un silencio.
 */
const NO_ATRIBUIBLES = {
  consumer_info:
    'No tiene columna de compañia. Un consumidor cuelga del EVENTO, y el enlace (`consumer_attending_event`) hoy esta vacio, asi que no hay camino. Se listan aparte los consumidores alcanzables por `record_event` y `device_activity_event`.',
  staff_member:
    'Ficha de persona, compartida: la misma persona puede estar en varias compañias. La pertenencia esta en `company_staff`, no aqui.',
  container_items:
    '`child_ids` es una lista en una sola celda, no una columna enlazable. Habria que parsearla para saber de quien es cada contenedor.',
  permissions: 'Catalogo del producto, igual para todas las compañias.',
  roles: 'Catalogo del producto.',
  role_permissions: 'Catalogo del producto.',
  industry_list: 'Catalogo del producto.',
  seq_0_49: 'Tabla auxiliar de numeros. No lleva datos.',
  platform_audit_actor_retention: 'Se indexa por operador del console, no por compañia cliente.',
};

/* ------------------------------------------------------------------ *
 * Logica pura, exportada para el test
 * ------------------------------------------------------------------ */

/**
 * Los ids, validados como ENTEROS. No es cosmetica: estos numeros se
 * interpolan en el SQL —`IN (...)` no admite una lista como parametro en este
 * driver—, asi que lo unico que separa esto de una inyeccion es que aqui no
 * pase nada que no sea un entero.
 */
const parseIds = (argv) => {
  const flag = argv.indexOf('--ids');
  const crudos =
    flag >= 0
      ? String(argv[flag + 1] || '').split(',')
      : argv.filter((a) => /^\d+$/.test(a));

  const ids = [];
  for (const raw of crudos) {
    const s = String(raw).trim();
    if (!s) continue;
    if (!/^\d+$/.test(s)) return { error: `"${s}" no es un id de compañia` };
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n <= 0) return { error: `"${s}" no es un id valido` };
    if (!ids.includes(n)) ids.push(n);
  }
  if (!ids.length) return { error: 'no se ha indicado ninguna compañia' };
  return { ids };
};

/**
 * Como se llega a cada tabla. Separa lo directo de lo derivado y, sobre todo,
 * deja fuera las VISTAS: `all_device_leases` es una vista sobre `lease_info` y
 * `member_assigned_device_lease`, asi que contar sus filas es contar dos veces
 * las mismas y sugerir un borrado que no existe.
 */
const planFor = ({ tablas, vistas, columnas }) => {
  const plan = [];
  const sinRegla = [];

  for (const t of tablas) {
    const cols = columnas[t] || [];
    const alias = ALIAS_COMPANY[t];

    if (cols.includes('company_id')) {
      plan.push({ tabla: t, modo: 'directo', via: 'company_id', where: (n) => `company_id IN (${n})` });
    } else if (alias && cols.includes(alias)) {
      plan.push({ tabla: t, modo: 'directo', via: alias, where: (n) => `${alias} IN (${n})` });
    } else if (EDGES[t]) {
      plan.push({ tabla: t, modo: 'derivado', ...EDGES[t] });
    } else if (NO_ATRIBUIBLES[t]) {
      sinRegla.push({ tabla: t, motivo: NO_ATRIBUIBLES[t], conocida: true });
    } else {
      // Tabla nueva que nadie ha clasificado. Se grita, no se ignora: en una
      // base sin claves foraneas, una tabla que nadie mira es exactamente como
      // se pierden datos sin enterarse.
      sinRegla.push({
        tabla: t,
        motivo: 'TABLA SIN CLASIFICAR: no tiene columna de compañia, no hay camino declarado y no esta en la lista de no atribuibles. Hay que decidir a mano.',
        conocida: false,
      });
    }
  }

  return { plan, sinRegla, vistas };
};

/* ------------------------------------------------------------------ *
 * Ejecucion
 * ------------------------------------------------------------------ */

const main = async () => {
  const { ids, error } = parseIds(process.argv.slice(2));
  if (error) {
    console.error('error: ' + error);
    console.error('uso: node scripts/company-data-footprint.js 56 59 148 [--json] [--sql]');
    process.exit(2);
  }

  const comoJson = process.argv.includes('--json');
  const verSql = process.argv.includes('--sql');
  const n = ids.join(',');

  require('dotenv').config({ quiet: true });
  const db = require('../mysql/database/config')();

  const [[{ esquema }]] = await db.query('SELECT DATABASE() AS esquema');

  const [filasTablas] = await db.query(
    `SELECT TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ?`,
    [esquema]
  );
  const tablas = filasTablas.filter((r) => r.TABLE_TYPE === 'BASE TABLE').map((r) => r.TABLE_NAME).sort();
  const vistas = filasTablas.filter((r) => r.TABLE_TYPE !== 'BASE TABLE').map((r) => r.TABLE_NAME).sort();

  const [filasCols] = await db.query(
    `SELECT TABLE_NAME, COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ?`,
    [esquema]
  );
  const columnas = {};
  for (const c of filasCols) (columnas[c.TABLE_NAME] ||= []).push(c.COLUMN_NAME);

  const { plan, sinRegla } = planFor({ tablas, vistas, columnas });

  // Las compañias, para poder decir de quien se habla.
  const [compañias] = await db.query(
    `SELECT company_id, company_name FROM company_info WHERE company_id IN (${n}) ORDER BY company_id`
  );
  const ausentes = ids.filter((i) => !compañias.some((c) => Number(c.company_id) === i));

  const resultado = [];
  for (const p of plan) {
    const sql = `SELECT COUNT(*) AS filas FROM \`${p.tabla}\` WHERE ${p.where(n)}`;
    try {
      const [[r]] = await db.query(sql);
      resultado.push({ tabla: p.tabla, modo: p.modo, via: p.via, why: p.why, filas: Number(r.filas), sql });
    } catch (e) {
      // Un fallo se REPORTA, no se cuenta como cero. Un cero inventado aqui es
      // una tabla que alguien se deja sin borrar o sin migrar.
      resultado.push({ tabla: p.tabla, modo: p.modo, via: p.via, why: p.why, filas: null, error: e.message, sql });
    }
  }

  resultado.sort((a, b) => (b.filas ?? -1) - (a.filas ?? -1) || a.tabla.localeCompare(b.tabla));
  const total = resultado.reduce((s, r) => s + (r.filas || 0), 0);
  const fallos = resultado.filter((r) => r.filas === null);
  const conDatos = resultado.filter((r) => r.filas > 0);

  if (comoJson) {
    console.log(JSON.stringify(
      { esquema, ids, compañias, ausentes, total, tablas: resultado, sinRegla, vistas },
      null, 2
    ));
    process.exit(fallos.length ? 1 : 0);
  }

  console.log(`Base: ${esquema} · ${tablas.length} tablas, ${vistas.length} vista(s)`);
  console.log('');
  console.log('COMPAÑIAS');
  for (const c of compañias) console.log('  ' + String(c.company_id).padStart(5) + '  ' + c.company_name);
  if (ausentes.length) console.log('  NO EXISTEN en company_info: ' + ausentes.join(', '));

  console.log('');
  console.log(`DATOS ENCONTRADOS — ${conDatos.length} tablas con filas, ${total} filas en total`);
  for (const r of conDatos) {
    console.log(
      '  ' + r.tabla.padEnd(32) + String(r.filas).padStart(8) + '  ' + r.modo + (r.via ? ' · ' + r.via : '')
    );
    if (verSql) console.log('      ' + r.sql.replace(/\s+/g, ' '));
  }

  const vacias = resultado.filter((r) => r.filas === 0);
  console.log('');
  console.log(`SIN FILAS (${vacias.length}): ` + vacias.map((r) => r.tabla).join(', '));

  if (fallos.length) {
    console.log('');
    console.log('NO SE PUDO CONTAR — esto NO es cero:');
    for (const r of fallos) console.log('  ' + r.tabla.padEnd(32) + r.error);
  }

  if (vistas.length) {
    console.log('');
    console.log('VISTAS, excluidas del recuento (sus filas ya se cuentan en las tablas de origen):');
    for (const v of vistas) console.log('  ' + v);
  }

  console.log('');
  console.log('NO ATRIBUIBLE A UNA COMPAÑIA:');
  for (const s of sinRegla) {
    console.log('  ' + s.tabla + (s.conocida ? '' : '   <-- SIN CLASIFICAR'));
    console.log('      ' + s.motivo);
  }

  console.log('');
  console.log('Recordatorio: esto es SOLO SQL. Mongo no se ha mirado.');

  const sinClasificar = sinRegla.filter((s) => !s.conocida);
  process.exit(fallos.length || sinClasificar.length ? 1 : 0);
};

module.exports = { parseIds, planFor, EDGES, ALIAS_COMPANY, NO_ATRIBUIBLES };

if (require.main === module) {
  main().catch((e) => {
    console.error('fallo: ' + (e && e.message ? e.message : e));
    process.exit(1);
  });
}
