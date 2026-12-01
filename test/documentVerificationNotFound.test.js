'use strict';

/**
 * Las tres rutas de comprobación de documentos firmados, cuando el
 * `verificationID` no existe (2026-11-30).
 *
 * Hasta hoy hacían `if (!contract || contract.length === 0) return;` — un
 * `return` sin respuesta. Nadie contestaba, así que la petición se quedaba
 * viva hasta el `res.setTimeout(30000)` de index.js: treinta segundos en
 * blanco y después un 408 que no dice qué falló. El dashboard llama a la
 * versión de staff desde cinco sitios, uno de ellos un hook que corre solo al
 * cargar la pantalla, así que el síntoma se reporta como "esa pestaña va
 * lenta" y no se rastrea nunca.
 *
 * Lo que fija este test es lo que de verdad importaba: que la petición
 * TERMINE. El 404 es la forma correcta de terminarla.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Los tres modelos devuelven "no existe" antes de requerir el controlador.
const noExiste = { findById: () => ({ lean: async () => null }) };
for (const m of ['Verification', 'VerificationConsumersLeaseContracts', 'VerificationMemberLeaseContracts']) {
  const p = path.resolve(__dirname, `../models/${m}.js`);
  require.cache[p] = { id: p, filename: p, loaded: true, exports: noExiste };
}

const {
  staffMemberVerificationSignedDocumentForAssignmentDevices,
  consumerMemberVerificationSignedDocumentForAssignmentDevices,
  memberVerificationSignedDocumentForAssignmentDevices,
} = require('../controller/document');

function fakeRes() {
  const r = { statusCode: null, body: null, contestó: false };
  r.status = (n) => { r.statusCode = n; return r; };
  r.json = (b) => { r.body = b; r.contestó = true; return r; };
  return r;
}

const HANDLERS = [
  ['staff_member', staffMemberVerificationSignedDocumentForAssignmentDevices],
  ['consumer_member', consumerMemberVerificationSignedDocumentForAssignmentDevices],
  ['member', memberVerificationSignedDocumentForAssignmentDevices],
];

for (const [nombre, handler] of HANDLERS) {
  test(`${nombre}/check_signed_document: un verificationID que no existe contesta 404, no se queda colgado`, async () => {
    const res = fakeRes();
    await handler({ body: { verificationID: '000000000000000000000000' } }, res);

    assert.ok(res.contestó, 'la petición se quedó sin respuesta: colgaría hasta el timeout de 30 s');
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.ok, false);
    assert.match(res.body.msg, /not found/i);
  });
}

test('las altas de verificación no vuelcan el cuerpo de la petición al log de errores', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../controller/document.js'), 'utf8');
  assert.ok(
    !source.includes('logger.error(req.body)'),
    'un `logger.error(req.body)` escribe identificadores del miembro y las URLs de sus contratos en el log, y además a nivel error (APP-2026-013, SI-11)',
  );
});
