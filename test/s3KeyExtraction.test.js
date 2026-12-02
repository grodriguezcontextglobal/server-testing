'use strict';

/**
 * De lo que hay guardado en `document_url` a la clave de S3 (2026-12-01).
 *
 * EL FALLO QUE FIJA ESTE ARCHIVO. `extractS3Key` usaba:
 *
 *     fullUrl.match(/\.com\/(.*)|\/(.*)/)
 *
 * y estaba rota para CUALQUIER `https://`, no solo para algún caso raro. La
 * alternancia de una expresión regular se resuelve **por posición, no por
 * alternativa**: el motor avanza carácter a carácter y en cada índice prueba
 * primero `\.com\/` y luego `\/`. La primera posición que casa algo es el
 * índice 6 —la barra de `https://`— y ahí gana la segunda. `.com/` no llegaba
 * a probarse nunca, así que la "clave" salía con el host dentro.
 *
 * Se descubrió porque un usuario vio un `NoSuchKey` de S3 al abrir un
 * documento de proveedor, y la cadena del campo `Resource` de ese error era,
 * carácter por carácter, la clave que producía esta función.
 *
 * POR QUÉ NO LO CAZÓ NADIE ANTES: en `document_url` conviven dos formas —unos
 * registros guardan la clave y otros la URL completa—, y con una clave la
 * función ni se llamaba. Un extractor roto puede parecer sano mucho tiempo si
 * la mitad de las llamadas no pasan por él. Por eso los casos de abajo cubren
 * LAS DOS formas, no solo la que falló.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

/* ----------------------------------------------------------------- *
 * El SDK de AWS, de mentira: lo que se comprueba es QUÉ se le manda,
 * no que S3 conteste.
 * ----------------------------------------------------------------- */

const enviados = [];

class ComandoFalso {
  constructor(input) {
    this.input = input;
  }
}
class GetObjectCommand extends ComandoFalso {}
class DeleteObjectCommand extends ComandoFalso {}
class PutObjectCommand extends ComandoFalso {}
class S3Client {
  async send(command) {
    enviados.push(command);
    return { $metadata: { httpStatusCode: 204 } };
  }
}

const stub = (modulo, exports) => {
  const p = require.resolve(modulo);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
};

stub('@aws-sdk/client-s3', {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
});
stub('@aws-sdk/s3-request-presigner', {
  getSignedUrl: async (client, command) => {
    enviados.push(command);
    return 'https://firmada.example/ok';
  },
});
stub('../helpers/logger', {
  info: () => {},
  warn: () => {},
  error: () => {},
});

process.env.AWS_REGION = 'us-east-2';
process.env.AWS_S3_BUCKET_NAME = 'devitrak.documents.admin.dashboard';

const {
  parseS3Location,
  getTemporaryDownloadUrl,
  deleteDocumentFromS3,
} = require('../helpers/s3Upload');

const BUCKET = 'devitrak.documents.admin.dashboard';
const CLAVE = 'companies/6a7d9ef28f33f83745aa54e2/provider_invoice/1796076559337-CONTRATO.pdf';

/* ----------------------------------------------------------------- *
 * La regresión, con la URL que lo destapó
 * ----------------------------------------------------------------- */

test('una URL completa NO mete el host dentro de la clave', () => {
  const url = `https://${BUCKET}.s3.us-east-2.amazonaws.com/${CLAVE}`;

  const { bucket, key } = parseS3Location(url, BUCKET);

  assert.equal(key, CLAVE);
  assert.equal(bucket, BUCKET);
  assert.ok(
    !key.includes('amazonaws.com'),
    'la clave volvió a llevar el host dentro: eso es exactamente el NoSuchKey del 2026-12-01'
  );
  assert.ok(!key.startsWith('/'), 'una clave de S3 no empieza por barra');
});

/* ----------------------------------------------------------------- *
 * Las dos formas que conviven en `document_url`
 * ----------------------------------------------------------------- */

test('una clave a secas se deja como está', () => {
  const { bucket, key } = parseS3Location(CLAVE, BUCKET);

  assert.equal(key, CLAVE);
  assert.equal(bucket, BUCKET);
});

test('una URL de estilo path se queda sin el bucket del principio', () => {
  // Es la forma que devuelve el propio firmador para un bucket con puntos.
  const url = `https://s3.us-east-2.amazonaws.com/${BUCKET}/${CLAVE}`;

  const { bucket, key } = parseS3Location(url, 'otro-bucket');

  assert.equal(key, CLAVE);
  assert.equal(bucket, BUCKET, 'el bucket sale de la URL, no del entorno');
});

test('espacios, comillas invertidas y barras de sobra no llegan a la clave', () => {
  const sucio = `  \`https://${BUCKET}.s3.us-east-2.amazonaws.com/${CLAVE}\`  `;

  assert.equal(parseS3Location(sucio, BUCKET).key, CLAVE);
  assert.equal(parseS3Location(`/${CLAVE}`, BUCKET).key, CLAVE);
});

test('un nombre de archivo con espacios vuelve en claro, no percent-encoded', () => {
  const clave = 'companies/abc/provider_contract/acta de entrega.pdf';
  const url = `https://${BUCKET}.s3.us-east-2.amazonaws.com/${encodeURI(clave)}`;

  assert.equal(parseS3Location(url, BUCKET).key, clave);
});

/* ----------------------------------------------------------------- *
 * Lo que de verdad se le manda a S3
 * ----------------------------------------------------------------- */

test('firmar desde una URL completa apunta a la clave real', async () => {
  enviados.length = 0;
  const url = `https://${BUCKET}.s3.us-east-2.amazonaws.com/${CLAVE}`;

  await getTemporaryDownloadUrl(url);

  const comando = enviados.at(-1);
  assert.equal(comando.input.Key, CLAVE);
  assert.equal(comando.input.Bucket, BUCKET);
});

test('firmar desde una clave sigue funcionando igual que antes', async () => {
  enviados.length = 0;

  await getTemporaryDownloadUrl(CLAVE);

  assert.equal(enviados.at(-1).input.Key, CLAVE);
});

/* ----------------------------------------------------------------- *
 * El borrado, que es la mitad peor
 * ----------------------------------------------------------------- */

test('borrar desde una URL completa borra el objeto, no una clave inventada', async () => {
  // S3 contesta 204 también para una clave que no existe, así que un borrado
  // mal dirigido NO falla: se lleva el registro de Mongo, contesta "Document
  // deleted successfully" y deja el PDF en el bucket para siempre. Esto es lo
  // único que separa ese silencio de un borrado de verdad.
  enviados.length = 0;
  const url = `https://${BUCKET}.s3.us-east-2.amazonaws.com/${CLAVE}`;

  await deleteDocumentFromS3(url);

  const comando = enviados.at(-1);
  assert.ok(comando instanceof DeleteObjectCommand);
  assert.equal(comando.input.Key, CLAVE, 'se borró una clave que no es la del documento');
  assert.equal(comando.input.Bucket, BUCKET);
  assert.ok(
    !comando.input.Key.includes('amazonaws.com'),
    'el borrado volvió a mandar el host dentro de la clave: S3 contesta 204 y el fichero se queda'
  );
});

test('borrar sin clave sigue siendo un error, no un 204 silencioso', async () => {
  await assert.rejects(() => deleteDocumentFromS3(''), /Missing required parameter/);
  await assert.rejects(() => deleteDocumentFromS3('https://x.s3.us-east-2.amazonaws.com/'), /Missing required parameter/);
});
