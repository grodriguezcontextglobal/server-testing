const {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
} = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const fs = require("fs");
const util = require("util");
const logger = require("./logger");
const unlinkFile = util.promisify(fs.unlink);

// Configure S3 Client
const s3Client = new S3Client({
  region: process.env.AWS_REGION,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  },
});

/**
 * Uploads a PDF file to AWS S3 with organized folder structure
 * @param {Object} file - The file object from multer
 * @param {Object} options - Upload options
 * @param {string} options.companyId - The company ID
 * @param {string} options.companyName - The company name for folder organization
 * @param {string} options.documentType - Type of document (e.g., 'policy', 'contract')
 * @param {Object} options.metadata - Additional metadata for the file
 * @returns {Promise<Object>} - The S3 upload result
 */
const uploadPdfToS3 = async (file, options) => {
  try {
    const { companyId, documentType = "general", metadata = {} } = options;

    if (!file || !companyId) {
      throw new Error("Missing required parameters: file, companyId");
    }

    // Validate file type
    if (file.mimetype !== "application/pdf") {
      throw new Error("Only PDF files are allowed");
    }

    // Construct the S3 key with organized folder structure
    const key = `companies/${companyId}/${documentType}/${Date.now()}-${
      file.originalname
    }`;

    // Read file content
    const fileContent = fs.readFileSync(file.path);

    // Prepare S3 upload command
    const uploadCommand = new PutObjectCommand({
      Bucket: process.env.AWS_S3_BUCKET_NAME,
      Key: key,
      Body: fileContent,
      ContentType: "application/pdf",
      Metadata: {
        companyId,
        documentType,
        originalName: file.originalname,
        uploadDate: new Date().toISOString(),
        ...metadata,
      },
    });

    // Upload to S3
    const uploadResult = await s3Client.send(uploadCommand);

    // Clean up temporary file
    await unlinkFile(file.path);

    return {
      ...uploadResult,
      Location: `https://${process.env.AWS_S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`,
    };
  } catch (error) {
    // Clean up temporary file if it exists
    if (file && file.path) {
      await unlinkFile(file.path).catch(console.error);
    }
    throw error;
  }
};

/**
 * Uploads an Excel file to AWS S3 with organized folder structure
 * @param {Object} file - The file object from multer
 * @param {Object} options - Upload options
 * @param {string} options.companyId - The company ID
 * @param {string} options.companyName - The company name for folder organization
 * @param {string} options.documentType - Type of document (e.g., 'inventory')
 * @param {Object} options.metadata - Additional metadata for the file
 * @returns {Promise<Object>} - The S3 upload result
 */
const uploadExcelToS3 = async (file, options) => {
  try {
    const { companyId, documentType = "inventory", metadata = {} } = options;

    if (!file || !companyId) {
      throw new Error("Missing required parameters: file, companyId");
    }

    // Validate file type
    const allowedMimeTypes = [
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", // .xlsx
      "application/vnd.ms-excel", // .xls
    ];

    if (!allowedMimeTypes.includes(file.mimetype)) {
      throw new Error("Only Excel files (.xlsx, .xls) are allowed");
    }

    // Construct the S3 key with organized folder structure
    const key = `companies/${companyId}/${documentType}/${Date.now()}-${
      file.originalname
    }`;

    // Read file content
    const fileContent = fs.readFileSync(file.path);

    // Prepare S3 upload command
    const uploadCommand = new PutObjectCommand({
      Bucket: process.env.AWS_S3_BUCKET_NAME,
      Key: key,
      Body: fileContent,
      ContentType: file.mimetype,
      Metadata: {
        companyId,
        documentType,
        originalName: file.originalname,
        uploadDate: new Date().toISOString(),
        ...metadata,
      },
    });

    // Upload to S3
    const uploadResult = await s3Client.send(uploadCommand);

    // Clean up temporary file
    await unlinkFile(file.path);

    return {
      ...uploadResult,
      Location: `https://${process.env.AWS_S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`,
      Key: key,
    };
  } catch (error) {
    // Clean up temporary file if it exists
    if (file && file.path) {
      await unlinkFile(file.path).catch(console.error);
    }
    throw error;
  }
};

/**
 * Sube un adjunto de correo (base64) a S3 antes de encolar el envío (ver
 * nodeMailer/notifications.js § returnedItemsToRenterNotification). El job de
 * la cola solo guarda la key devuelta aquí, nunca el base64 — evita acercarse
 * al límite de 16MB por documento de MongoDB con adjuntos grandes.
 * @param {Object} params
 * @param {string} params.content - Contenido en base64.
 * @param {string} params.filename
 * @param {string} [params.contentType]
 * @returns {Promise<{key: string}>}
 */
const uploadNotificationAttachment = async ({ content, filename, contentType }) => {
  const key = `notification-attachments/${Date.now()}-${filename}`;
  const buffer = Buffer.from(content, "base64");

  await s3Client.send(
    new PutObjectCommand({
      Bucket: process.env.AWS_S3_BUCKET_NAME,
      Key: key,
      Body: buffer,
      ContentType: contentType || "application/octet-stream",
    })
  );

  return { key };
};

/**
 * Sube el .xlsx ya generado del export de inventario y devuelve su key.
 *
 * Toma una RUTA en disco, no un buffer, porque el handler escribe el libro con
 * el writer en streaming de exceljs: un inventario de 50.000 ítems nunca llega
 * a estar entero en memoria del worker, que es justo el problema que el export
 * en cola viene a resolver. `uploadExcelToS3` no sirve aquí — espera el objeto
 * `file` de multer (un fichero que SUBE el usuario), y este lo generamos
 * nosotros.
 *
 * El fichero temporal se borra siempre, también si la subida falla: son unas
 * decenas de MB por export y el worker es un proceso de vida larga.
 *
 * @param {Object} params
 * @param {string} params.filePath - Ruta del .xlsx generado.
 * @param {string} params.companyId
 * @param {string} params.fileName - Nombre con el que se descargará.
 * @returns {Promise<{key: string}>}
 */
const UPLOAD_MAX_ATTEMPTS = Number(process.env.S3_EXPORT_UPLOAD_ATTEMPTS || 3);

/**
 * Bucket de los exports de inventario.
 *
 * Va aparte del de documentos porque su ciclo de vida es el contrario: un
 * documento que sube un cliente se guarda, y un export es un fichero de usar y
 * tirar -- la URL prefirmada dura 15 minutos y el objeto no le sirve a nadie
 * despues. `devitrak-inventory-exports` (us-east-2) tiene una regla que los
 * borra al dia; sin ella, cada pulsacion del boton Export dejaba en el bucket de
 * documentos, para siempre, el inventario completo de una compania.
 *
 * SE LEE EN CADA LLAMADA, no al cargar el modulo: nssm y dotenv definen el
 * entorno antes de que arranque el proceso, pero las pruebas lo cambian entre
 * casos, y un valor congelado al `require` haria pasar pruebas que mienten.
 *
 * Cae a `AWS_S3_BUCKET_NAME` si no esta definida, para que este codigo se pueda
 * desplegar ANTES de configurar la variable sin cambiar el comportamiento.
 */
const exportsBucket = () =>
  process.env.AWS_S3_EXPORTS_BUCKET || process.env.AWS_S3_BUCKET_NAME;

/**
 * Errores de subida que merecen otro intento: cortes de red y fallos del lado
 * de S3. Un 403 (credenciales) o un 404 (bucket) NO se reintentan — repetirlos
 * solo retrasa el error de verdad y lo entierra bajo tres trazas iguales.
 */
const RETRIABLE_UPLOAD_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ERR_STREAM_PREMATURE_CLOSE",
  "RequestTimeout",
  "InternalError",
  "SlowDown",
  "TimeoutError",
]);

const isRetriableUploadError = (error) => {
  if (!error) return false;
  const status = error.$metadata && error.$metadata.httpStatusCode;
  if (status && (status >= 500 || status === 429)) return true;
  return RETRIABLE_UPLOAD_CODES.has(error.code) || RETRIABLE_UPLOAD_CODES.has(error.name);
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Envía el comando reintentando, y CONSTRUYÉNDOLO DE NUEVO en cada intento.
 *
 * Por qué existe esto y no basta el reintento del SDK: el SDK v3 reintenta solo
 * (`standard`, 3 intentos) y ECONNRESET entra en lo que reintentaría, pero **no
 * puede reintentar una petición cuyo cuerpo es un stream** — ya se consumió y no
 * se rebobina. Las otras subidas de este fichero pasan un Buffer, que sí es
 * replayable, así que se curan solas; el export es la única que no, y es la que
 * falló en producción el 22-sep (job `inventory:export`, `read ECONNRESET`).
 *
 * La cola acabó reintentando el job entero, que con 1.625 filas costó dos
 * segundos — pero con 200.000 son minutos de releer MySQL y regenerar el .xlsx
 * por un corte de un segundo al subir. Por eso el reintento va aquí, pegado a
 * lo que falló, y no en el job.
 *
 * `buildCommand` es una función, no un comando: cada intento necesita un stream
 * nuevo. Pasar el mismo objeto reintentaría con un stream ya agotado y fallaría
 * igual, solo que más lento.
 */
const sendWithRetry = async ({
  send,
  buildCommand,
  attempts = UPLOAD_MAX_ATTEMPTS,
  onRetry,
  delayFn = wait,
}) => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await send(buildCommand());
    } catch (error) {
      if (attempt >= attempts || !isRetriableUploadError(error)) throw error;
      if (onRetry) onRetry(error, attempt);
      await delayFn(attempt * 500);
    }
  }
};

const uploadInventoryExportToS3 = async ({ filePath, companyId, fileName }) => {
  if (!filePath || !companyId || !fileName) {
    throw new Error("Missing required parameters: filePath, companyId, fileName");
  }

  // La clave se calcula UNA vez, fuera del bucle: un reintento tiene que
  // sobrescribir el mismo objeto, no dejar uno huérfano por intento.
  const key = `companies/${companyId}/inventory-exports/${Date.now()}-${fileName}`;
  // El bucket se resuelve UNA vez y se devuelve con la clave: quien firme la URL
  // tiene que firmar contra el mismo sitio donde se subio. Leerlo dos veces del
  // entorno invita a que subida y firma discrepen -- y eso no falla, produce una
  // URL que da error de S3 mientras el job dice `done`.
  const bucket = exportsBucket();

  try {
    await sendWithRetry({
      send: (command) => s3Client.send(command),
      buildCommand: () =>
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: fs.createReadStream(filePath),
          ContentType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          // Sin esto el navegador abre la URL prefirmada en una pestaña en vez de
          // descargar, y el usuario acaba con un .xlsx renderizado como basura.
          ContentDisposition: `attachment; filename="${fileName}"`,
          Metadata: {
            companyId: String(companyId),
            documentType: "inventory-export",
            generatedAt: new Date().toISOString(),
          },
        }),
      onRetry: (error, attempt) =>
        logger.warn(
          `Export ${key}: intento ${attempt} de subida falló (${error.code || error.name}), reintentando`
        ),
    });

    return { key, bucket };
  } finally {
    // Una sola vez, después del último intento: borrarlo entre intentos dejaría
    // al siguiente sin fichero que subir.
    await unlinkFile(filePath).catch((error) =>
      logger.warn(`No se pudo borrar el export temporal ${filePath}: ${error.message}`)
    );
  }
};

const streamToBuffer = (stream) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(Buffer.concat(chunks)));
  });

/**
 * Descarga un objeto de S3 y lo devuelve como base64 — usado por el worker
 * justo antes de enviar el correo, para resolver los `attachmentRefs` del job
 * a los `attachments` reales que espera SendGrid.
 * @param {string} key
 * @returns {Promise<string>} contenido en base64
 */
const fetchAttachmentAsBase64 = async (key) => {
  const command = new GetObjectCommand({
    Bucket: process.env.AWS_S3_BUCKET_NAME,
    Key: key,
  });

  const response = await s3Client.send(command);
  const buffer = await streamToBuffer(response.Body);
  return buffer.toString("base64");
};

/**
 * De lo que haya guardado en `document_url` a `{ bucket, key }`.
 *
 * POR QUÉ EXISTE ESTA FUNCIÓN Y NO LA ANTERIOR. La anterior era:
 *
 *     fullUrl.match(/\.com\/(.*)|\/(.*)/)
 *
 * y estaba rota para CUALQUIER `https://`. La alternancia de una expresión
 * regular se resuelve **por posición, no por alternativa**: el motor avanza
 * carácter a carácter y en cada índice prueba primero `\.com\/` y luego `\/`.
 * La primera posición que casa algo es el índice 6 —la barra de `https://`—
 * y ahí gana la segunda alternativa. `.com/` no llegaba a probarse nunca.
 *
 * Resultado medido con una URL real (2026-12-01):
 *
 *   entra  https://mi.bucket.s3.us-east-2.amazonaws.com/companies/x/doc.pdf
 *   salía  "/mi.bucket.s3.us-east-2.amazonaws.com/companies/x/doc.pdf"
 *
 * o sea el host METIDO DENTRO de la clave. Firmar eso produce una URL
 * perfectamente válida contra un objeto que no existe, y el usuario ve un
 * `NoSuchKey` de S3 en la cara. Esa cadena era, carácter por carácter, el
 * campo `Resource` del error.
 *
 * POR QUÉ NO SE NOTABA. En `document_url` conviven dos formas: unos registros
 * guardan la CLAVE y otros la URL completa que devuelve `uploadPdfToS3` en su
 * `Location`. Con una clave la función ni se llamaba, así que un extractor
 * roto parecía funcionar. Mientras las dos formas convivan, esto tiene que
 * aceptar las dos.
 *
 * EL BUCKET SE DEVUELVE, no se asume. La lección ya estaba escrita en
 * `getTemporaryDownloadUrl`: quien sube devuelve su bucket y quien firma lo
 * usa, porque leerlo dos veces del entorno invita a que subida y firma
 * discrepen — y eso no falla, produce una URL que da error de S3.
 *
 * @param {string} value Clave, URL virtual-hosted o URL de estilo path.
 * @param {string} [fallbackBucket] El que se usa si el valor no dice ninguno.
 * @returns {{bucket: string|undefined, key: string}}
 */
function parseS3Location(value, fallbackBucket) {
  const raw = String(value == null ? "" : value).trim().replace(/`/g, "");

  // Una clave a secas: ni host del que sacar bucket, ni nada que decodificar.
  if (!/^https?:\/\//i.test(raw)) {
    return { bucket: fallbackBucket, key: raw.replace(/^\/+/, "") };
  }

  const url = new URL(raw);
  // `pathname` viene percent-encoded; las claves se guardan en claro.
  let path = decodeURIComponent(url.pathname).replace(/^\/+/, "");
  let bucket = fallbackBucket;

  // Virtual-hosted: `<bucket>.s3.<region>.amazonaws.com/<clave>`.
  const virtualHosted = /^(.+?)\.s3[.-][^.]+\.amazonaws\.com$/i.exec(url.hostname)
    || /^(.+?)\.s3\.amazonaws\.com$/i.exec(url.hostname);
  if (virtualHosted) {
    bucket = virtualHosted[1];
    return { bucket, key: path };
  }

  // Estilo path: `s3.<region>.amazonaws.com/<bucket>/<clave>`. El bucket es el
  // primer segmento, y NO se compara contra el del entorno a propósito: si la
  // URL apunta a otro bucket, lo correcto es firmar contra ese y no contra el
  // configurado, que es justo el fallo que se quiere evitar.
  const slash = path.indexOf("/");
  if (slash > 0) {
    bucket = path.slice(0, slash);
    path = path.slice(slash + 1);
  }

  return { bucket, key: path };
}

/**
 * Generates a temporary download URL for an S3 object
 * @param {string} key - The S3 object key
 * @param {number} expirationMinutes - URL expiration time in minutes (default: 5)
 * @param {Object} [options]
 * @param {string} [options.bucket] - Bucket donde vive el objeto. Sin esto, la
 *   firma iba SIEMPRE contra `AWS_S3_BUCKET_NAME`, así que un objeto subido a
 *   otro bucket —los exports, desde que tienen el suyo— producía una URL
 *   perfectamente válida apuntando a donde el fichero no está: error de S3 en la
 *   cara del usuario con el job en `done`. Quien sube devuelve su bucket; quien
 *   firma lo usa.
 * @returns {Promise<string>} - The temporary download URL
 */
const getTemporaryDownloadUrl = async (key, expirationMinutes = 5, { bucket } = {}) => {
  // Siempre se interpreta, nunca "solo si parece una URL": esa condición era
  // la que dejaba pasar la forma equivocada sin que nadie lo viera.
  const parsed = parseS3Location(key, bucket || process.env.AWS_S3_BUCKET_NAME);
  const sanitazedKey = parsed.key;
  const bucketName = bucket || parsed.bucket || process.env.AWS_S3_BUCKET_NAME;

  if (!sanitazedKey) {
    throw new Error("Failed to generate download URL: empty S3 key");
  }

  try {
    logger.info(`Generating download URL for key: ${sanitazedKey}`);
    const command = new GetObjectCommand({
      Bucket: bucketName,
      Key: sanitazedKey,
    });

    const signedUrl = await getSignedUrl(s3Client, command, {
      expiresIn: expirationMinutes * 60,
    });

    return signedUrl;
  } catch (error) {
    throw new Error(`Failed to generate download URL: ${error.message}`);
  }
};

/**
 * Borra un documento de S3.
 *
 * SANEA LA CLAVE, Y ESTA ES LA MITAD QUE MÁS IMPORTABA. Antes recibía
 * `document.document_url` tal cual, así que con una URL completa el
 * `DeleteObject` iba contra una clave que no existe — y **S3 contesta 204
 * igual**, porque borrar algo ausente no es un error para él. La consecuencia
 * era silenciosa y de una sola dirección: el registro desaparecía de Mongo, la
 * API contestaba "Document deleted successfully", el dashboard lo repetía al
 * usuario, y el PDF se quedaba en el bucket para siempre. Un dato de cliente
 * sobreviviendo a una eliminación que el sistema confirmó.
 *
 * @param {string} key Clave o URL completa del objeto a borrar.
 * @returns {Promise<Object>} El resultado de la eliminación.
 */
const deleteDocumentFromS3 = async (key) => {
  try {
    if (!key) {
      throw new Error("Missing required parameter: key");
    }

    const parsed = parseS3Location(key, process.env.AWS_S3_BUCKET_NAME);
    if (!parsed.key) {
      throw new Error("Missing required parameter: key");
    }

    const command = new DeleteObjectCommand({
      Bucket: parsed.bucket || process.env.AWS_S3_BUCKET_NAME,
      Key: parsed.key,
    });

    const deleteResult = await s3Client.send(command);
    return deleteResult;
  } catch (error) {
    throw new Error(`Failed to delete document: ${error.message}`);
  }
};

/**
 * Sube un export del console de plataforma (CSV) y devuelve donde quedo.
 *
 * No reutiliza uploadInventoryExportToS3 por tres motivos concretos, no por
 * gusto: aquel fija el ContentType de xlsx, mete la clave bajo
 * `companies/<id>/inventory-exports/` y EXIGE companyId. Un export del
 * console cruza compañias por definicion, asi que no hay un companyId que
 * poner, y colgarlo del arbol de una compañia cualquiera seria mentir sobre
 * a quien pertenece el fichero.
 *
 * Devuelve { bucket, key }. NO devuelve una URL prefirmada, a proposito: el
 * fichero lleva datos de varias compañias y el contrato del console pide que
 * se sirva por ruta autenticada, para que la descarga pase la misma puerta
 * que paso el export y deje su propia fila de auditoria. Ver
 * controller/platformExport.js.
 */
const uploadPlatformExportToS3 = async ({ filePath, fileName, operatorUid }) => {
  if (!filePath || !fileName) {
    throw new Error("Missing required parameters: filePath, fileName");
  }
  // La clave se calcula UNA vez: un reintento sobrescribe el mismo objeto en
  // vez de dejar un huerfano por intento (misma razon que en el export de
  // inventario).
  const key = `platform-exports/${Date.now()}-${fileName}`;
  const bucket = exportsBucket();

  await sendWithRetry({
    send: (command) => s3Client.send(command),
    buildCommand: () =>
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: fs.createReadStream(filePath),
        ContentType: "text/csv; charset=utf-8",
        ContentDisposition: `attachment; filename="${fileName}"`,
        Metadata: { scope: "platform-console", operatorUid: String(operatorUid || "") },
      }),
  });

  return { bucket, key };
};

/**
 * Abre un objeto de S3 para servirlo por una ruta autenticada.
 *
 * Devuelve { body, contentType, contentLength }, donde `body` es un stream
 * que se canaliza a la respuesta. Es la alternativa a getTemporaryDownloadUrl
 * cuando el fichero NO debe quedar accesible por enlace.
 */
const getExportObjectStream = async ({ bucket, key }) => {
  if (!bucket || !key) throw new Error("Missing required parameters: bucket, key");
  const out = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return {
    body: out.Body,
    contentType: out.ContentType || "text/csv; charset=utf-8",
    contentLength: out.ContentLength,
  };
};

module.exports = {
  uploadPlatformExportToS3,
  getExportObjectStream,
  parseS3Location,
  uploadPdfToS3,
  uploadExcelToS3,
  uploadInventoryExportToS3,
  exportsBucket,
  sendWithRetry,
  isRetriableUploadError,
  uploadNotificationAttachment,
  fetchAttachmentAsBase64,
  getTemporaryDownloadUrl,
  deleteDocumentFromS3,
};
