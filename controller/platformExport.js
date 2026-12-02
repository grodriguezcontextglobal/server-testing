/**
 * Export CSV del console de plataforma — las dos rutas que faltaban.
 *
 *   POST /api/platform/exports              -> 202 { jobId }
 *   GET  /api/jobs/owned/:jobId             -> polling (ya existia, sin tocar)
 *   GET  /api/platform/exports/:jobId/file  -> el fichero
 *
 * Contrato: reports/FRONTEND_console_endpoints_2026-11-25.md §6.
 *
 * POR QUE EL FICHERO NO VA POR URL PREFIRMADA, que es como lo hace
 * inventory:export: este fichero cruza compañias. Una URL firmada seria un
 * fichero con datos de varios clientes alcanzable por cualquiera que tenga el
 * enlace, desde una sesion que nunca paso `requirePlatformConsole`. Sirviendolo
 * por ruta, la descarga pasa la MISMA cadena que paso el export —incluida
 * `auditPlatformAccess`, que deja su propia fila— y el enlace no existe fuera
 * de la sesion.
 *
 * `/api/jobs/owned/:jobId` SI vale para un operador del console, y esa era la
 * duda que el dashboard dejo abierta: `getOwnedJobStatus` compara
 * `context.uid === req.uid` y nada mas, sin filtro por compañia. Basta encolar
 * con el uid del operador. No hace falta un `/api/platform/exports/:jobId`.
 */
const Job = require("../models/Job");
const logger = require("../helpers/logger");
const { enqueue, extractJobContext } = require("../helpers/queue");
const { respondError } = require("../helpers/errorResponder");
const { getExportObjectStream } = require("../helpers/s3Upload");
const { RESOURCES, isSupportedResource } = require("../queue/handlers/platformExport");

const JOB_TYPE = "platform:export";

/** El unico formato del contrato. Se acepta vacio y se asume csv. */
const SUPPORTED_FORMATS = ["csv"];

/**
 * POST /api/platform/exports
 * Cuerpo: { resource, format: "csv", filters: {...} }
 *
 * `filters` es el juego de filtros de la pantalla SIN `page` ni `limit`: un
 * export es del conjunto filtrado, nunca de la pagina en la que alguien este.
 * Si llegan, se ignoran aqui en vez de confiar en que el cliente los quite.
 */
const createPostPlatformExport = ({ enqueueFn = enqueue } = {}) =>
  async function postPlatformExport(request, response) {
    try {
      const body = request.body || {};
      const resource = String(body.resource || "").trim();
      const format = String(body.format || "csv").trim().toLowerCase();

      if (!isSupportedResource(resource)) {
        return response.status(400).json({
          ok: false,
          msg: `Unsupported resource "${resource}"`,
          supported: RESOURCES,
        });
      }
      if (!SUPPORTED_FORMATS.includes(format)) {
        return response.status(400).json({
          ok: false,
          msg: `Unsupported format "${format}"`,
          supported: SUPPORTED_FORMATS,
        });
      }

      // Sin dueño no hay polling posible: `/jobs/owned/:jobId` responde 404 a
      // un job sin `context.uid`. Mismo motivo y mismo 401 que en
      // mysql/controllers/inventoryExport.js.
      const context = extractJobContext(request);
      if (!context?.uid) {
        return response.status(401).json({ ok: false, msg: "Unauthorized" });
      }

      // `page` y `limit` fuera: el export es del filtro, no de la pagina.
      const { page, limit, ...filters } = body.filters || {};

      const job = await enqueueFn(JOB_TYPE, { resource, format, filters }, { context });

      return response.status(202).json({
        ok: true,
        msg: "Export queued",
        jobId: job.id,
        resource,
        format,
      });
    } catch (error) {
      return respondError(request, response, error);
    }
  };

/**
 * GET /api/platform/exports/:jobId/file
 *
 * 404 —no 403— cuando el job no existe, no tiene dueño o es de otro operador.
 * Es la misma regla que `getOwnedJobStatus`, y por el mismo motivo: un 403
 * confirmaria que ese jobId existe.
 */
const createGetPlatformExportFile = ({
  findById = (id) => Job.findById(id),
  getStream = getExportObjectStream,
} = {}) =>
  async function getPlatformExportFile(request, response) {
    try {
      if (!request.uid) {
        return response.status(401).json({ ok: false, msg: "Unauthorized" });
      }

      let job = null;
      try {
        job = await findById(request.params.jobId);
      } catch (_err) {
        // Un jobId con forma invalida hace fallar el cast de Mongo. Es un
        // "no existe", no un 500.
        job = null;
      }

      if (
        !job ||
        job.type !== JOB_TYPE ||
        !job.context?.uid ||
        String(job.context.uid) !== String(request.uid)
      ) {
        return response.status(404).json({ ok: false, msg: "Export not found" });
      }

      if (job.status !== "done") {
        // El fichero aun no existe. 409 y no 404: el job SI es suyo y existe,
        // solo que todavia no ha terminado, y el cliente puede reintentar.
        return response.status(409).json({
          ok: false,
          msg: "Export is not ready yet",
          status: job.status,
        });
      }

      const { bucket, key, fileName } = job.result || {};
      if (!bucket || !key) {
        return response.status(410).json({
          ok: false,
          msg: "Export file is no longer available",
        });
      }

      const object = await getStream({ bucket, key });
      response.setHeader("Content-Type", object.contentType);
      response.setHeader(
        "Content-Disposition",
        `attachment; filename="${fileName || "export.csv"}"`
      );
      if (object.contentLength) {
        response.setHeader("Content-Length", String(object.contentLength));
      }
      // Un export lleva datos de clientes: que no se quede en ninguna cache
      // intermedia ni en el disco del navegador.
      response.setHeader("Cache-Control", "no-store");

      object.body.on("error", (err) => {
        logger.error("platform export stream failed", { err: err.message });
        // La cabecera ya salio, asi que no hay JSON de error que mandar: se
        // corta la respuesta para que el cliente vea un fichero truncado y no
        // uno corrupto que parezca completo.
        response.destroy(err);
      });

      return object.body.pipe(response);
    } catch (error) {
      return respondError(request, response, error);
    }
  };

const postPlatformExport = createPostPlatformExport();
const getPlatformExportFile = createGetPlatformExportFile();

module.exports = {
  postPlatformExport,
  getPlatformExportFile,
  createPostPlatformExport,
  createGetPlatformExportFile,
  JOB_TYPE,
  SUPPORTED_FORMATS,
};
