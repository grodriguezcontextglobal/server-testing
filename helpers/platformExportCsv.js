/**
 * Escritor CSV en streaming para los exports del console de plataforma.
 *
 * Por que CSV y no el xlsx de inventory:export: el contrato del console
 * (reports/FRONTEND_console_endpoints_2026-11-25.md §6) pide `format: "csv"`,
 * y el boton de las pantallas dice "Export CSV". Un .xlsx con ese boton seria
 * un fichero que el operador no pidio.
 *
 * Escribe fila a fila a un stream: ni las filas ni el fichero se materializan
 * enteros en memoria, igual que hace queue/handlers/inventoryExport.js con
 * exceljs.
 *
 * ESCAPADO (RFC 4180): se entrecomilla SIEMPRE que el valor lleve coma,
 * comilla, salto de linea o retorno, y las comillas internas se duplican.
 *
 * El separador de linea es CRLF, que es lo que dice el RFC y lo que Excel
 * espera; con LF a secas, Excel en Windows mete todo en una celda.
 */

/** Un valor suelto, ya escapado. `null` y `undefined` salen como celda vacia. */
const cell = (value) => {
  if (value === null || value === undefined) return '';
  // Una fecha se escribe en ISO UTC, que es lo que el console usa en el resto
  // del contrato; su `toString()` por defecto saldria en la zona del servidor.
  const raw = value instanceof Date ? value.toISOString() : String(value);
  if (!/[",\r\n]/.test(raw)) return raw;
  return '"' + raw.split('"').join('""') + '"';
};

const line = (values) => values.map(cell).join(',') + '\r\n';

/**
 * Escribe la cabecera y devuelve un escritor de filas.
 *
 * @param {object}   opts
 * @param {object}   opts.stream   Destino con .write(string) (un WriteStream).
 * @param {string[]} opts.columns  Claves de la fila, en orden. Son tambien el
 *                                 titulo de cada columna: vienen de los
 *                                 mapeadores de helpers/platformConsole.js, de
 *                                 modo que el CSV y la pantalla ensenan lo
 *                                 mismo y con el mismo nombre.
 */
const createCsvWriter = ({ stream, columns }) => {
  if (!stream || typeof stream.write !== 'function') {
    throw new TypeError('createCsvWriter: a stream with write() is required');
  }
  if (!Array.isArray(columns) || columns.length === 0) {
    throw new TypeError('createCsvWriter: columns are required');
  }

  // El BOM de UTF-8. Sin el, Excel abre el fichero en la codificacion local y
  // destroza cualquier acento: "Almacén" se lee "AlmacÃ©n". No molesta a nadie
  // que lea el CSV por programa.
  stream.write('﻿');
  stream.write(line(columns));

  let written = 0;
  return {
    writeRow(row = {}) {
      stream.write(line(columns.map((c) => row[c])));
      written += 1;
    },
    get rowCount() {
      return written;
    },
  };
};

module.exports = { createCsvWriter, cell, line };
