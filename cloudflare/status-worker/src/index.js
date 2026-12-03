/**
 * Vigilante externo + página de estado — Cloudflare Worker.
 *
 * POR QUÉ EXISTE, Y POR QUÉ NO LO HACE KUMA. Uptime Kuma corre DENTRO de la VM
 * de producción, así que:
 *
 *   1. No puede sondear `https://db.devitrak.net` — hairpin NAT: la petición
 *      sale a la IP pública y el cortafuegos no la devuelve hacia dentro. La
 *      cadena externa (DNS, TLS, IIS) es invisible desde allí.
 *   2. Si la VM se apaga, Kuma se apaga con ella y NO AVISA DE NADA. El fallo
 *      más grande es justo el que no cubre.
 *
 * Este Worker cierra las dos cosas, y de paso es quien puede sostener una
 * página de estado pública: vive fuera, así que sigue respondiendo el día que
 * el servidor no responde — que es el único día en que alguien la mira.
 *
 * REPARTO DE PAPELES (DESIGN_monitoring_uptime_kuma.md §8.5):
 *   - Kuma  → vigilancia interna profunda: localhost:7453, la cola, los latidos
 *             de los workers. Todo el detalle que NO se publica.
 *   - Este  → la verdad publicada: ¿se llega al servicio desde internet?
 *
 * Y LO QUE NO PUEDE VER SONDEANDO se lo cuenta Kuma por `POST /ingest`: un
 * worker de la cola parado no cambia nada de `/health` ni de `/ready`, así que
 * desde fuera es invisible. Kuma es el sensor, este Worker el publicador.
 *
 * Sobre lo publicado se pueden escribir INCIDENTES a mano (`/admin`), porque el
 * estado automático contesta "¿está arriba?" y un cliente que ve rojo quiere
 * leer qué pasa y cuándo volverán a contarle algo.
 */

/* ------------------------------------------------------------------ *
 * Qué se publica
 *
 * La regla de §8.1: la página pública habla de COMPONENTES DE NEGOCIO, no de
 * dependencias técnicas. Un cliente no sabe qué es Redis ni tiene por qué; sabe
 * si puede asignar un equipo esta mañana. Y ese vocabulario además protege: no
 * revela la arquitectura ni de quién dependemos.
 *
 * Por eso el sondeo interno y el nombre público están separados aquí: se puede
 * cambiar lo que se enseña sin tocar lo que se mide.
 * ------------------------------------------------------------------ */

const COMPONENTS = [
  {
    key: "application",
    label: "Application",
    source: "probe",
    // Las etiquetas y descripciones son TEXTO DE CARA AL CLIENTE, así que van en
    // inglés aunque los comentarios de este repositorio estén en español.
    description: "The service responds over the public internet",
    originVar: "TARGET_ORIGIN",
    path: "/health",
    evaluate: (response) => (response.ok ? "operational" : "down"),
  },
  {
    key: "core_services",
    label: "Core services",
    source: "probe",
    description: "Database and supporting services",
    originVar: "TARGET_ORIGIN",
    path: "/ready",
    // `/ready` devuelve 503 solo si cae una dependencia CRÍTICA (MySQL o Mongo);
    // Redis y el worker de Go degradan manteniendo el 200. Se respeta esa
    // distinción, pero sin publicar CUÁL de ellas está mal.
    evaluate: (response, body) => {
      if (!response.ok) return "down";
      if (body && body.status === "degraded") return "degraded";
      return "operational";
    },
  },
  {
    key: "background_jobs",
    label: "Background jobs",
    source: "push",
    description: "Emails, exports and bulk operations",
  },

  /* --------------------------------------------------------------- *
   * Los dos orígenes del dashboard (DVK-ADMIN-2026-002)
   *
   * POR QUÉ LOS VIGILA ESTE WORKER Y NO UN CHECK DEL PROPIO DASHBOARD: el
   * 2026-11-23 los dos devolvieron 500 en frío mientras su service worker
   * seguía sirviendo la aplicación desde la precaché, así que todo el que
   * tenía la pestaña abierta vio una aplicación que funcionaba. Una
   * comprobación hecha desde un navegador NO PODÍA VER esa caída. Esta sale de
   * un servidor, sin caché y sin service worker, que es el punto entero.
   *
   * La otra mitad del argumento es la cadencia: GitHub Actions honra ~1 de
   * cada 60 ejecuciones programadas (medido por ellos: ocho en 3,4 días con un
   * cron de cada 10 minutos). Este Worker corre cada minuto.
   *
   * `publish: false`: se vigilan y se avisa por Teams, pero NO salen en la
   * página pública. Publicarlos cambia lo que ve un cliente, y esa es otra
   * decisión — no se toma de rebote al añadir un sondeo.
   *
   * LO QUE ESTO NO ES, medido el 2026-12-01: `admin`, `ops` y `db` resuelven
   * los TRES a 108.18.55.2 y los sirve el mismo openresty. No son tres caminos
   * independientes: un fallo del proxy se los lleva a la vez, y entonces estas
   * dos filas no dicen nada que no dijera ya `/health`. Lo que SÍ añaden es el
   * fallo de la APLICACIÓN —el 500 en frío del 11-23— que `/health` de la API
   * no ve, porque no es la misma aplicación.
   * --------------------------------------------------------------- */
  {
    key: "admin_dashboard",
    label: "Admin dashboard",
    source: "probe",
    publish: false,
    description: "Admin web application (internal watch)",
    originVar: "ADMIN_ORIGIN",
    path: "/",
    evaluate: (response) => (response.ok ? "operational" : "down"),
  },
  {
    key: "ops_console",
    label: "Ops console",
    source: "probe",
    publish: false,
    description: "Operations console (internal watch)",
    originVar: "OPS_ORIGIN",
    // `/` contesta 302 hacia `/platform` (medido 2026-12-01) y `fetch` sigue la
    // redirección, así que lo que se evalúa es el estado del DESTINO. No
    // cambiar esto por un "exigir 200 en el primer salto": dejaría el sondeo
    // en rojo permanente sin que nada esté fallando.
    path: "/",
    evaluate: (response) => (response.ok ? "operational" : "down"),
  },
];

/** Los que este Worker sondea por su cuenta. */
const CHECKS = COMPONENTS.filter((component) => component.source === "probe");

/**
 * Los que salen en la página pública.
 *
 * Vigilar algo y publicarlo son dos decisiones distintas, y hasta ahora
 * coincidían por accidente: todo lo que se medía se enseñaba. `publish: false`
 * permite lo primero sin lo segundo, que es lo que pide una consola interna.
 */
const PUBLISHED = COMPONENTS.filter((component) => component.publish !== false);

/* ------------------------------------------------------------------ *
 * Lo que Kuma cuenta desde dentro
 *
 * Un worker de la cola parado NO se ve desde fuera: `/ready` comprueba MySQL,
 * Mongo, Redis y el worker de Go, y los tres workers de Node no están en esa
 * lista. Kuma sí lo ve, porque no sondea: espera un latido. Así que Kuma es el
 * sensor y este Worker el publicador.
 *
 * REPARTO, para no duplicar avisos: quien avisa a Teams de estos cambios es
 * KUMA, que ya lo hace con sus reintentos y su anti-parpadeo. El `/ingest` solo
 * actualiza lo que se publica. Si notificara también, cada incidente llegaría
 * dos veces al canal y en una semana nadie los leería.
 * ------------------------------------------------------------------ */

/**
 * Qué monitor de Kuma alimenta qué componente público.
 *
 * Un monitor que no esté aquí se IGNORA a propósito: crear un monitor nuevo en
 * Kuma no puede cambiar por accidente lo que ven los clientes. Para publicar
 * algo nuevo hay que añadirlo aquí, que es una decisión y deja rastro.
 *
 * Los monitores de la API y de las dependencias no aparecen: esos los sondea
 * este Worker por su cuenta, y dejar que Kuma los tocara sería que dos fuentes
 * se pisaran el mismo componente.
 */
const MONITOR_COMPONENT = {
  "Email worker": "background_jobs",
  "Bulk worker (bulk + heavy)": "background_jobs",
  "Delete worker": "background_jobs",
  "In-process worker (API)": "background_jobs",
  "Overdue reminders (daily)": "background_jobs",
  "Consent expiry (daily)": "background_jobs",
};

/** Estados de latido de Kuma: 0 caído, 1 arriba, 2 pendiente, 3 mantenimiento. */
const kumaStatus = (value) => {
  if (value === 1 || value === "1") return "operational";
  if (value === 0 || value === "0") return "down";
  return null; // pendiente o mantenimiento: todavía no es un hecho
};

/**
 * De los monitores al componente.
 *
 * Un worker parado es **degraded**, no **down**, y la distinción importa: la
 * cola es durable (`claimOne` reclama de forma atómica y `recoverStale` rescata
 * lo que quedó a medias), así que el trabajo no se pierde — se retrasa. Decirle
 * a un cliente que está "caído" algo que solo va con retraso es exagerar, y una
 * página de estado que exagera se deja de mirar igual que una que miente.
 */
const componentFromMonitors = (rows) =>
  rows.some((row) => row.status === "down") ? "degraded" : "operational";

/**
 * Cuanto tiempo estuvo caido un monitor dentro de una ventana, a partir de sus
 * TRANSICIONES.
 *
 * Es exacto, no muestreado: Kuma solo habla cuando algo cambia, asi que se sabe
 * el instante de cada cambio y el tiempo entre dos de ellos es tiempo cierto.
 * Un muestreo cada minuto, en cambio, solo puede decir "en algun momento de
 * este minuto".
 *
 * LO QUE NO HACE, y es deliberado: si no se sabe con que estado ENTRA la
 * ventana, devuelve `unknown` en vez de suponer que estaba bien. Un monitor del
 * que no hay dato no es un monitor con 100 %. Es la misma regla que ya aplica
 * `publishedStatus` con los estados caducados.
 */
const uptimeFromTransitions = ({ transitions = [], from, to, initial = null }) => {
  const start = Date.parse(from);
  const end = Date.parse(to);
  const windowMs = Number.isFinite(start) && Number.isFinite(end) ? end - start : 0;
  const sinDatos = { uptime: null, downMs: 0, windowMs, incidents: 0, unknown: true };

  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return sinDatos;

  const ordenadas = transitions
    .filter((t) => t && Number.isFinite(Date.parse(t.at)) && t.to_status)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  // El estado con el que entra la ventana: el ultimo conocido antes de ella y,
  // si no lo hay, el `from_status` de la primera transicion de dentro — que es
  // justamente lo que habia antes.
  let estado = initial;
  if (!estado && ordenadas.length) estado = ordenadas[0].from_status || null;
  if (!estado) return sinDatos;

  let cursor = start;
  let downMs = 0;
  let incidents = 0;

  for (const t of ordenadas) {
    // Se recorta a la ventana: una transicion de fuera no puede aportar tiempo.
    const at = Math.min(Math.max(Date.parse(t.at), start), end);
    if (estado === "down") downMs += at - cursor;
    // Se cuentan las caidas que EMPIEZAN dentro. Una que venia de antes ya se
    // conto en su ventana, y volver a contarla aqui inflaria el numero.
    if (t.to_status === "down" && estado !== "down") incidents += 1;
    estado = t.to_status;
    cursor = at;
  }
  if (estado === "down") downMs += end - cursor;

  return { uptime: 1 - downMs / windowMs, downMs, windowMs, incidents, unknown: false };
};


/** Fallos consecutivos antes de cambiar el estado publicado. Ver §8.3: un
 *  tropiezo de red no puede anunciarle a tus clientes que estás caído. */
const FAILURES_BEFORE_DOWN = 2;

const PROBE_TIMEOUT_MS = 10_000;
const HISTORY_DAYS = 90;

/**
 * Retencion del historial POR MONITOR (`monitor_events`).
 *
 * Mucho mas larga que la de `checks` porque es otra cosa: aquello son
 * muestras por minuto —caras— y esto son transiciones, que para un worker
 * sano son unas pocas al año. Trece meses y medio permite comparar un mes
 * contra el mismo mes del año pasado, que es la pregunta que se acaba
 * haciendo, y aun asi pone un techo: un monitor que parpadee sin parar no
 * puede crecer sin limite.
 */
const MONITOR_HISTORY_DAYS = 400;

/**
 * A partir de aquí, un estado guardado deja de ser creíble y se publica como
 * «sin datos».
 *
 * POR QUÉ ES IMPRESCINDIBLE: si el cron dejara de ejecutarse —cuota agotada,
 * despliegue roto, un cambio de plan— las filas se quedarían congeladas y la
 * página seguiría afirmando que todo va bien **indefinidamente**, con datos de
 * hace semanas. Una página de estado que miente en verde es peor que no
 * tenerla: es la única que un cliente mira cuando algo le falla.
 *
 * Diez minutos son diez rondas perdidas. Suficiente para no saltar por un
 * reintento del propio Cloudflare, y poco para no sostener una mentira.
 */
const STALE_AFTER_MS = 10 * 60_000;

/* ------------------------------------------------------------------ *
 * Sondeo
 * ------------------------------------------------------------------ */

const probe = async (origin, check) => {
  const startedAt = Date.now();
  try {
    const response = await fetch(`${origin}${check.path}`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: {
        "user-agent": "devitrak-status-worker",
        // `cf.cacheTtl: 0` desactiva la caché de Cloudflare, no la de un CDN
        // ajeno delante del origen. Sin esta cabecera, ese CDN puede contestar
        // con una copia guardada y el sondeo daría verde sobre un origen que
        // está devolviendo 500 — exactamente el fallo que esto vigila.
        "cache-control": "no-cache",
      },
      cf: { cacheTtl: 0 },
    });

    let body = null;
    try {
      body = await response.json();
    } catch {
      // Un cuerpo que no es JSON no invalida el sondeo: `/health` podría cambiar
      // y el código de estado sigue siendo la señal principal.
    }

    return {
      status: check.evaluate(response, body),
      latencyMs: Date.now() - startedAt,
      detail: `HTTP ${response.status}`,
    };
  } catch (error) {
    return {
      status: "down",
      latencyMs: Date.now() - startedAt,
      // El mensaje se guarda para nosotros; NUNCA se publica (ver buildSnapshot).
      detail: error.name === "TimeoutError" ? "timeout" : String(error.message || error),
    };
  }
};

/* ------------------------------------------------------------------ *
 * Estado, con freno al parpadeo
 * ------------------------------------------------------------------ */

const OPERATIONAL = "operational";

/**
 * Decide el estado PUBLICADO a partir del observado.
 *
 * Subir es inmediato y salir de «operational» cuesta N observaciones seguidas, a
 * propósito: anunciar una recuperación de más dura un minuto, anunciar una caída
 * de más quema la credibilidad de la página — que es lo único que la hace valer
 * para vender.
 *
 * `degraded` cuenta igual que `down` para el freno: lo que se frena es
 * *abandonar* el verde, venga de donde venga.
 */
const nextState = (previous, observed) => {
  // Primera observación de este componente: se fija sin avisar. Un despliegue
  // nuevo no debe abrir con un mensaje de "recuperado" de algo que nunca cayó.
  if (!previous) return { status: observed, failures: 0, changed: true, first: true };

  if (observed === previous.status) return { status: observed, failures: 0, changed: false };

  if (observed === OPERATIONAL) return { status: observed, failures: 0, changed: true };

  const failures = previous.failures + 1;
  if (failures < FAILURES_BEFORE_DOWN) {
    // Todavía no se publica: se mantiene el estado anterior y se cuenta.
    return { status: previous.status, failures, changed: false };
  }
  return { status: observed, failures: 0, changed: true };
};

/* ------------------------------------------------------------------ *
 * Aviso a Teams
 * ------------------------------------------------------------------ */

const STATUS_COLOR = {
  operational: "good",
  degraded: "warning",
  down: "attention",
};

const notifyTeams = async (env, { label, status, previous, detail }) => {
  if (!env.TEAMS_WEBHOOK_URL) return;

  const card = {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.5",
          body: [
            {
              type: "TextBlock",
              size: "Medium",
              weight: "Bolder",
              color: STATUS_COLOR[status] || "default",
              // En inglés, igual que las alertas de Uptime Kuma: caen en el
              // mismo canal y mezclar idiomas hace ilegible un hilo de incidente.
              text: `[${label}] ${status === "operational" ? "recovered" : `went ${status}`}`,
            },
            {
              type: "FactSet",
              facts: [
                { title: "Source", value: "External watchdog (Cloudflare)" },
                { title: "Previous", value: previous || "—" },
                { title: "Detail", value: detail || "—" },
                { title: "Time (UTC)", value: new Date().toISOString() },
              ],
            },
          ],
        },
      },
    ],
  };

  try {
    await fetch(env.TEAMS_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(card),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch (error) {
    // Que el canal no conteste no puede tumbar la ronda de sondeos: el estado
    // ya quedó guardado y la página lo enseñará igual.
    console.log(`teams notify failed: ${error.message}`);
  }
};

/* ------------------------------------------------------------------ *
 * La ronda
 * ------------------------------------------------------------------ */

const runChecks = async (env) => {
  const at = new Date().toISOString();

  for (const check of CHECKS) {
    // Cada sondeo trae su propia variable de origen. Si falta, se SALTA, y eso
    // no es cortesía: `fetch("undefined/")` lanza, el fallo se guardaría como
    // "down" y a los dos minutos el canal recibiría la caída de algo que nadie
    // llegó a configurar.
    const origin = env[check.originVar || "TARGET_ORIGIN"];
    if (!origin) continue;

    const observed = await probe(origin, check);

    const previous = await env.DB.prepare(
      "SELECT status, failures FROM component_state WHERE component = ?"
    )
      .bind(check.key)
      .first();

    const next = nextState(previous, observed.status);

    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO checks (component, at, observed, latency_ms, detail) VALUES (?, ?, ?, ?, ?)"
      ).bind(check.key, at, observed.status, observed.latencyMs, observed.detail),
      // Agregado diario, en la misma tanda: dos numeros por componente y dia.
      // Es lo que permite que la pagina no tenga que recorrer el historial.
      env.DB.prepare(
        `INSERT INTO daily_uptime (component, day, ok, total) VALUES (?, ?, ?, 1)
         ON CONFLICT(component, day) DO UPDATE SET
           ok = daily_uptime.ok + excluded.ok,
           total = daily_uptime.total + 1`
      ).bind(check.key, at.slice(0, 10), observed.status === "down" ? 0 : 1),
      env.DB.prepare(
        `INSERT INTO component_state (component, status, failures, since, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(component) DO UPDATE SET
           status = excluded.status,
           failures = excluded.failures,
           since = CASE WHEN component_state.status = excluded.status
                        THEN component_state.since ELSE excluded.since END,
           updated_at = excluded.updated_at`
      ).bind(check.key, next.status, next.failures, at, at),
    ]);

    if (next.changed) {
      await env.DB.prepare(
        "INSERT INTO events (component, at, from_status, to_status, detail) VALUES (?, ?, ?, ?, ?)"
      )
        .bind(check.key, at, previous ? previous.status : null, next.status, observed.detail)
        .run();

      if (!next.first) {
        await notifyTeams(env, {
          label: check.label,
          status: next.status,
          previous: previous ? previous.status : null,
          detail: observed.detail,
        });
      }
    }
  }

  // Poda: el historial que se publica son 90 días, y sin esto la tabla crece sin
  // techo a 1.440 filas por componente y día.
  //
  // UNA VEZ AL DÍA, NO EN CADA RONDA, y esto no es una optimización: es la causa
  // de una caída real. Este DELETE recorre la tabla entera, así que ejecutarlo
  // cada minuto eran ~8.900 filas leídas × 1.440 rondas ≈ 12,8 millones al día,
  // contra el límite gratuito de 5 millones de D1. El 2026-09-28 la cuota se
  // agotó a las 10:14 UTC y el vigilante se quedó mudo el resto del día — sin
  // avisar a nadie, porque el que avisa es él.
  //
  // A las 03:0x UTC, que es la franja más tranquila y no compite con nada.
  const now = new Date();
  if (now.getUTCHours() === 3 && now.getUTCMinutes() < 2) {
    const cutoff = new Date(Date.now() - HISTORY_DAYS * 86_400_000).toISOString();
    await env.DB.prepare("DELETE FROM checks WHERE at < ?").bind(cutoff).run();

    // El historial por monitor aguanta mucho mas: son transiciones, no
    // muestras. La poda esta por el caso patologico, no por el normal.
    const cutoffMonitores = new Date(Date.now() - MONITOR_HISTORY_DAYS * 86_400_000).toISOString();
    await env.DB.prepare("DELETE FROM monitor_events WHERE at < ?").bind(cutoffMonitores).run();
  }
};

/* ------------------------------------------------------------------ *
 * El snapshot público
 *
 * ESTE es el único sitio donde se decide qué sale a internet. Si un dato no se
 * construye aquí, no hay forma de que se filtre a la página — ni el `detail` de
 * los sondeos (que puede llevar mensajes de error), ni los nombres de las
 * dependencias, ni latencias por ruta.
 * ------------------------------------------------------------------ */

/**
 * El estado publicable de un componente: lo guardado, salvo que sea viejo.
 * «No lo sé» es una respuesta honesta; «todo bien» con datos de ayer no lo es.
 */
const publishedStatus = (state, now = Date.now(), { source = "probe" } = {}) => {
  if (!state) return "unknown";

  // La caducidad solo aplica a lo que SONDEAMOS, porque eso se refresca cada
  // minuto y su silencio es una anomalía. Lo que llega empujado desde Kuma solo
  // llega cuando algo CAMBIA: un sistema sano puede pasar semanas sin decir
  // nada, y caducarlo lo pondría en "sin datos" justo por ir todo bien.
  //
  // La contrapartida, y hay que tenerla presente: si Kuma dejara de funcionar
  // con la VM en pie, este componente se quedaría congelado en su último valor.
  // Esa clase de fallo la cubre el sondeo de `/health` y `/ready`, no esto.
  if (source === "push") return state.status;

  const updatedAt = Date.parse(state.updated_at);
  if (!Number.isFinite(updatedAt) || now - updatedAt > STALE_AFTER_MS) return "unknown";
  return state.status;
};

/**
 * El titular de la página.
 *
 * El orden importa: una caída conocida manda sobre un componente sin datos
 * —es más accionable—, pero `unknown` manda sobre `operational`, porque no
 * tener datos NO es estar bien.
 */
const overallOf = (components) => {
  if (components.some((c) => c.status === "down")) return "down";
  if (components.some((c) => c.status === "degraded")) return "degraded";
  if (components.some((c) => c.status === "unknown")) return "unknown";
  return "operational";
};

const buildSnapshot = async (env) => {
  const states = await env.DB.prepare(
    "SELECT component, status, since, updated_at FROM component_state"
  ).all();
  const byComponent = new Map((states.results || []).map((row) => [row.component, row]));

  // Del agregado diario, no del historial crudo: 90 filas por componente en vez
  // de ~259.000. Ver el comentario de `daily_uptime` en schema.sql.
  const since = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
  const uptime = await env.DB.prepare(
    `SELECT component, ROUND(100.0 * SUM(ok) / SUM(total), 2) AS pct
       FROM daily_uptime WHERE day >= ? AND total > 0 GROUP BY component`
  )
    .bind(since)
    .all();
  const uptimeBy = new Map((uptime.results || []).map((row) => [row.component, row.pct]));

  // Solo lo PUBLICABLE. Un componente con `publish: false` se vigila y avisa
  // por Teams, pero no existe para quien mira la página: ni en la lista, ni en
  // el titular que calcula `overallOf`.
  const components = PUBLISHED.map((check) => {
    const state = byComponent.get(check.key);
    const status = publishedStatus(state, Date.now(), { source: check.source });
    return {
      key: check.key,
      name: check.label,
      description: check.description,
      status,
      // Si el dato es viejo, tampoco se publica desde cuándo: sería una fecha
      // que sugiere una certeza que ya no tenemos.
      since: status === "unknown" ? null : state.since,
      uptime90d: uptimeBy.has(check.key) ? uptimeBy.get(check.key) : null,
    };
  });

  return {
    overall: overallOf(components),
    components,
    incident: await activeIncident(env),
    generatedAt: new Date().toISOString(),
  };
};

/* ------------------------------------------------------------------ *
 * La página
 * ------------------------------------------------------------------ */

const LABEL = {
  operational: "Operational",
  degraded: "Degraded",
  down: "Down",
  unknown: "No recent data",
};

const HEADLINE = {
  operational: "All systems operational",
  degraded: "Partially degraded service",
  down: "Service disruption",
  // Nunca "todo bien": si no hay datos recientes, se dice.
  unknown: "Status data unavailable",
};

const page = (snapshot) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Devitrak Status</title>
<style>
  :root {
    --bg: #fbfbfa; --fg: #1a1a18; --muted: #6b6b66; --card: #ffffff;
    --line: #e6e6e2; --ok: #2f8f5b; --warn: #b8791f; --bad: #c0392b;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: #16161a; --fg: #ececea; --muted: #9a9a95; --card: #1e1e23;
      --line: #2c2c33; --ok: #4caf7d; --warn: #d69a3c; --bad: #e06c5a;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: var(--bg); color: var(--fg);
    font: 16px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  .wrap { max-width: 720px; margin: 0 auto; padding: 48px 16px 64px; }
  h1 { font-size: 1.35rem; margin: 0 0 4px; letter-spacing: -0.01em; }
  .sub { color: var(--muted); font-size: .9rem; margin: 0 0 32px; }
  .overall {
    display: flex; align-items: center; gap: 12px; padding: 18px 20px;
    border: 1px solid var(--line); border-radius: 12px; background: var(--card);
    margin-bottom: 28px; font-weight: 600;
  }
  .dot { width: 11px; height: 11px; border-radius: 50%; flex: none; }
  .operational .dot, .dot.operational { background: var(--ok); }
  .degraded .dot, .dot.degraded { background: var(--warn); }
  .down .dot, .dot.down { background: var(--bad); }
  .unknown .dot, .dot.unknown { background: var(--muted); }
  ul { list-style: none; margin: 0; padding: 0; border: 1px solid var(--line);
       border-radius: 12px; background: var(--card); overflow: hidden; }
  li { display: flex; align-items: center; gap: 12px; padding: 16px 20px;
       border-top: 1px solid var(--line); }
  li:first-child { border-top: none; }
  .name { font-weight: 500; }
  .desc { color: var(--muted); font-size: .82rem; }
  .right { margin-left: auto; text-align: right; font-size: .82rem; color: var(--muted); }
  .state { font-weight: 500; font-size: .9rem; }
  .state.operational { color: var(--ok); }
  .state.degraded { color: var(--warn); }
  .state.down { color: var(--bad); }
  .incident { border: 1px solid var(--line); border-left: 3px solid var(--warn);
              border-radius: 12px; background: var(--card); padding: 20px; margin-bottom: 28px; }
  .incident h2 { font-size: 1rem; margin: 0 0 2px; }
  .incident .when { color: var(--muted); font-size: .8rem; margin-bottom: 14px; }
  .upd { border-top: 1px solid var(--line); padding-top: 12px; margin-top: 12px; }
  .upd:first-of-type { border-top: none; padding-top: 0; margin-top: 0; }
  .upd .head { font-size: .78rem; text-transform: uppercase; letter-spacing: .04em;
               color: var(--warn); font-weight: 600; }
  .upd .at { color: var(--muted); font-weight: 400; text-transform: none; letter-spacing: 0; }
  .upd p { margin: 4px 0 0; }
  footer { color: var(--muted); font-size: .78rem; margin-top: 28px; }
  @media (max-width: 480px) { .wrap { padding-top: 32px; } .desc { display: none; } }
</style>
</head>
<body>
<div class="wrap">
  <h1>Devitrak Status</h1>
  <p class="sub">Current availability of the Devitrak platform.</p>

  <div class="overall ${snapshot.overall}">
    <span class="dot"></span>
    <span>${HEADLINE[snapshot.overall] || HEADLINE.unknown}</span>
  </div>

  ${
    snapshot.incident
      ? `<div class="incident">
    <h2>${escapeHtml(snapshot.incident.title)}</h2>
    <div class="when">Started ${escapeHtml(snapshot.incident.started_at)}</div>
    ${snapshot.incident.updates
      .map(
        (update) => `<div class="upd">
      <div class="head">${INCIDENT_LABEL[update.state] || escapeHtml(update.state)} <span class="at">· ${escapeHtml(update.at)}</span></div>
      <p>${escapeHtml(update.message)}</p>
    </div>`
      )
      .join("\n    ")}
  </div>`
      : ""
  }

  <ul>
    ${snapshot.components
      .map(
        (component) => `<li>
      <span class="dot ${component.status}"></span>
      <span>
        <div class="name">${component.name}</div>
        <div class="desc">${component.description}</div>
      </span>
      <span class="right">
        <div class="state ${component.status}">${LABEL[component.status] || component.status}</div>
        ${component.uptime90d === null ? "" : `<div>${component.uptime90d}% · 90 days</div>`}
      </span>
    </li>`
      )
      .join("\n    ")}
  </ul>

  <footer>Checked every minute from outside our network · Updated ${snapshot.generatedAt}</footer>
</div>
</body>
</html>`;

/**
 * Formulario para publicar incidentes.
 *
 * POR QUÉ UNA PÁGINA Y NO SOLO `curl`: esto se usa con el servicio caído, con
 * prisa y probablemente desde el móvil. Un comando con comillas anidadas y una
 * cabecera es justo lo que no se acierta en ese momento. La página no contiene
 * ningún secreto: el token lo escribe quien la usa y solo vive en su navegador.
 */
/* ------------------------------------------------------------------ *
 * Historial interno — workers y servidores
 *
 * NO ES LA PAGINA PUBLICA, y la diferencia importa. La publica habla de
 * componentes de negocio ("Background jobs") a proposito, para no publicar el
 * mapa de la arquitectura. Esta dice "Delete worker" y "Email worker", que es
 * informacion interna: por eso los datos van detras del token, igual que
 * `/incident`.
 *
 * Los dos lados salen de sitios distintos porque se recogen distinto:
 *   - workers    -> `monitor_events`, transiciones que empuja Kuma
 *   - servidores -> `daily_uptime`, ya agregado por el cron desde el dia uno
 * ------------------------------------------------------------------ */

const historyJson = async (request, env) => {
  if (!env.INGEST_TOKEN) return new Response("not configured", { status: 503 });

  const url = new URL(request.url);
  const provided =
    request.headers.get("x-status-token") || url.searchParams.get("token");
  if (provided !== env.INGEST_TOKEN) return new Response("unauthorized", { status: 401 });

  const pedidos = parseInt(url.searchParams.get("days") || "30", 10);
  const days = Math.min(Math.max(Number.isFinite(pedidos) ? pedidos : 30, 1), MONITOR_HISTORY_DAYS);
  const to = new Date().toISOString();
  const from = new Date(Date.now() - days * 86_400_000).toISOString();

  const filas = await env.DB.prepare(
    `SELECT monitor, component, at, from_status, to_status
       FROM monitor_events WHERE at >= ? ORDER BY at`
  )
    .bind(from)
    .all();

  // Con que estado entra cada monitor en la ventana. Sin esto, un worker que
  // lleva caido desde antes saldria como "sin datos" justo cuando mas importa.
  const previas = await env.DB.prepare(
    `SELECT monitor, to_status FROM monitor_events
      WHERE id IN (SELECT MAX(id) FROM monitor_events WHERE at < ? GROUP BY monitor)`
  )
    .bind(from)
    .all();
  const inicial = new Map((previas.results || []).map((r) => [r.monitor, r.to_status]));

  const actuales = await env.DB.prepare(
    "SELECT monitor, component, status, updated_at FROM monitor_state"
  ).all();

  const porMonitor = new Map();
  for (const r of actuales.results || []) {
    porMonitor.set(r.monitor, {
      monitor: r.monitor,
      component: r.component,
      current: r.status,
      updatedAt: r.updated_at,
      transitions: [],
    });
  }
  for (const r of filas.results || []) {
    if (!porMonitor.has(r.monitor)) {
      // Un monitor que dejo historial y ya no esta en `monitor_state` sigue
      // contando: borrarlo de la vista seria borrar sus caidas pasadas.
      porMonitor.set(r.monitor, {
        monitor: r.monitor,
        component: r.component,
        current: null,
        updatedAt: null,
        transitions: [],
      });
    }
    porMonitor.get(r.monitor).transitions.push({
      at: r.at,
      from_status: r.from_status,
      to_status: r.to_status,
    });
  }

  const monitors = [...porMonitor.values()]
    .map((m) => ({
      ...m,
      ...uptimeFromTransitions({
        transitions: m.transitions,
        from,
        to,
        initial: inicial.get(m.monitor) || null,
      }),
    }))
    .sort((a, b) => a.monitor.localeCompare(b.monitor));

  // Servidores. `daily_uptime` existe justamente para no recorrer `checks`.
  const diario = await env.DB.prepare(
    `SELECT component, day, ok, total FROM daily_uptime
      WHERE day >= ? AND total > 0 ORDER BY component, day`
  )
    .bind(from.slice(0, 10))
    .all();

  const incidencias = await env.DB.prepare(
    `SELECT component, at, from_status, to_status FROM events
      WHERE at >= ? ORDER BY at DESC LIMIT 200`
  )
    .bind(from)
    .all();

  return Response.json(
    {
      from,
      to,
      days,
      monitors,
      daily: diario.results || [],
      events: incidencias.results || [],
    },
    { headers: { "cache-control": "no-store" } }
  );
};

/**
 * La pagina del historial. No lleva ningun dato dentro: es un cascaron con un
 * campo de token que pide `/api/history.json`, igual que `/admin`. Asi el HTML
 * se puede servir sin autenticar sin filtrar nada.
 *
 * Nota para quien la edite: esto vive dentro de una plantilla, asi que el
 * guion del cliente usa concatenacion y NO plantillas — un `${` aqui lo
 * interpretaria el Worker al construir la pagina, no el navegador.
 */
const historyPage = () => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Service history</title>
<style>
  :root { --bg:#fbfbfa; --fg:#1a1a18; --muted:#6b6b66; --card:#fff; --line:#e6e6e2; --accent:#b8791f;
          --ok:#2f7d4f; --down:#b3261e; --unknown:#8a8a85; }
  @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
    --bg:#16161a; --fg:#ececea; --muted:#9a9a95; --card:#1e1e23; --line:#2c2c33; --accent:#d69a3c;
    --ok:#5cb87f; --down:#e2695f; --unknown:#777772; } }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--fg);
         font:16px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  .wrap { max-width:880px; margin:0 auto; padding:40px 16px 64px; }
  h1 { font-size:1.2rem; margin:0 0 4px; }
  h2 { font-size:.95rem; margin:32px 0 10px; }
  p.sub { color:var(--muted); font-size:.88rem; margin:0 0 20px; }
  .bar { display:flex; gap:10px; flex-wrap:wrap; align-items:flex-end; }
  label { display:block; font-size:.78rem; font-weight:600; margin:0 0 5px; color:var(--muted); }
  input, select { padding:9px 11px; font:inherit; color:var(--fg);
    background:var(--card); border:1px solid var(--line); border-radius:8px; }
  button { padding:9px 16px; font:inherit; font-weight:600; cursor:pointer;
    background:var(--accent); color:#fff; border:none; border-radius:8px; }
  table { width:100%; border-collapse:collapse; margin-top:4px; font-size:.86rem; }
  th, td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--line); }
  th { font-size:.74rem; text-transform:uppercase; letter-spacing:.04em; color:var(--muted); font-weight:600; }
  td.num { text-align:right; font-variant-numeric:tabular-nums; }
  .pill { display:inline-block; padding:1px 8px; border-radius:999px; font-size:.74rem; font-weight:600; }
  .s-operational { background:color-mix(in srgb, var(--ok) 16%, transparent); color:var(--ok); }
  .s-down { background:color-mix(in srgb, var(--down) 16%, transparent); color:var(--down); }
  .s-unknown { background:color-mix(in srgb, var(--unknown) 16%, transparent); color:var(--unknown); }
  .spark { display:flex; gap:1px; }
  .spark i { width:4px; height:16px; border-radius:1px; background:var(--unknown); }
  #out { margin-top:14px; font-size:.84rem; color:var(--muted); white-space:pre-wrap; }
  .empty { color:var(--muted); font-size:.86rem; padding:10px 0; }
</style>
</head>
<body>
<div class="wrap">
  <h1>Service history</h1>
  <p class="sub">Internal view. Per-worker detail is deliberately not on the public status page.</p>

  <div class="bar">
    <div style="flex:1 1 220px">
      <label for="token">Token</label>
      <input id="token" type="password" autocomplete="off" placeholder="INGEST_TOKEN" style="width:100%">
    </div>
    <div>
      <label for="days">Window</label>
      <select id="days">
        <option value="7">7 days</option>
        <option value="30" selected>30 days</option>
        <option value="90">90 days</option>
        <option value="365">1 year</option>
      </select>
    </div>
    <button id="go">Load</button>
  </div>
  <div id="out"></div>

  <div id="body" hidden>
    <h2>Background workers</h2>
    <div id="workers"></div>
    <h2>Servers</h2>
    <div id="servers"></div>
    <h2>Recent transitions</h2>
    <div id="events"></div>
  </div>
</div>

<script>
  var $ = function (id) { return document.getElementById(id); };

  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function pill(status) {
    var cls = status === 'operational' ? 's-operational'
            : status === 'down' ? 's-down' : 's-unknown';
    return '<span class="pill ' + cls + '">' + esc(status || 'no data') + '</span>';
  }

  // Sin dato NO es 100 %. Se dice que no se sabe.
  function pct(m) {
    if (m.unknown || m.uptime === null) return '--';
    return (m.uptime * 100).toFixed(m.uptime > 0.9999 ? 3 : 2) + ' %';
  }

  function dur(ms) {
    if (!ms) return '0';
    var s = Math.round(ms / 1000);
    if (s < 90) return s + 's';
    var mnt = Math.round(s / 60);
    if (mnt < 90) return mnt + 'm';
    var h = Math.round(mnt / 60);
    if (h < 48) return h + 'h';
    return Math.round(h / 24) + 'd';
  }

  function table(head, rows) {
    if (!rows.length) return '<p class="empty">Nothing recorded in this window.</p>';
    return '<table><thead><tr>' + head.join('') + '</tr></thead><tbody>'
         + rows.join('') + '</tbody></table>';
  }

  function render(data) {
    $('workers').innerHTML = table(
      ['<th>Worker</th>', '<th>Now</th>', '<th class="num">Uptime</th>',
       '<th class="num">Down</th>', '<th class="num">Outages</th>', '<th>Last change</th>'],
      data.monitors.map(function (m) {
        return '<tr><td>' + esc(m.monitor) + '</td>'
          + '<td>' + pill(m.current) + '</td>'
          + '<td class="num">' + pct(m) + '</td>'
          + '<td class="num">' + dur(m.downMs) + '</td>'
          + '<td class="num">' + m.incidents + '</td>'
          + '<td>' + esc(m.updatedAt ? m.updatedAt.replace('T', ' ').slice(0, 16) : '') + '</td></tr>';
      })
    );

    // Servidores: una barra por dia, de lo que el cron ya agrego.
    var porComp = {};
    data.daily.forEach(function (d) {
      (porComp[d.component] = porComp[d.component] || []).push(d);
    });
    var comps = Object.keys(porComp).sort();
    $('servers').innerHTML = table(
      ['<th>Component</th>', '<th class="num">Uptime</th>', '<th class="num">Days</th>', '<th>By day</th>'],
      comps.map(function (c) {
        var ds = porComp[c];
        var ok = 0, total = 0;
        var barras = ds.map(function (d) {
          ok += d.ok; total += d.total;
          var r = d.total ? d.ok / d.total : 0;
          var col = r > 0.999 ? 'var(--ok)' : (r > 0.95 ? 'var(--accent)' : 'var(--down)');
          return '<i style="background:' + col + '" title="' + esc(d.day) + ': '
               + (r * 100).toFixed(2) + ' %"></i>';
        }).join('');
        return '<tr><td>' + esc(c) + '</td>'
          + '<td class="num">' + (total ? (ok / total * 100).toFixed(3) + ' %' : '--') + '</td>'
          + '<td class="num">' + ds.length + '</td>'
          + '<td><div class="spark">' + barras + '</div></td></tr>';
      })
    );

    $('events').innerHTML = table(
      ['<th>When</th>', '<th>Component</th>', '<th>Change</th>'],
      data.events.map(function (e) {
        return '<tr><td>' + esc(e.at.replace('T', ' ').slice(0, 16)) + '</td>'
          + '<td>' + esc(e.component) + '</td>'
          + '<td>' + pill(e.from_status) + ' &rarr; ' + pill(e.to_status) + '</td></tr>';
      })
    );

    $('body').hidden = false;
  }

  $('go').addEventListener('click', function () {
    var token = $('token').value.trim();
    if (!token) { $('out').textContent = 'Token required.'; return; }
    $('out').textContent = 'Loading...';
    fetch('/api/history.json?days=' + encodeURIComponent($('days').value), {
      headers: { 'x-status-token': token },
      cache: 'no-store'
    })
      .then(function (r) {
        if (r.status === 401) throw new Error('Wrong token.');
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (data) {
        $('out').textContent = data.monitors.length + ' monitors, '
          + data.days + ' days, since ' + data.from.slice(0, 10) + '.';
        render(data);
      })
      .catch(function (e) { $('out').textContent = e.message; $('body').hidden = true; });
  });
</script>
</body>
</html>`;

const adminPage = () => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Post status update</title>
<style>
  :root { --bg:#fbfbfa; --fg:#1a1a18; --muted:#6b6b66; --card:#fff; --line:#e6e6e2; --accent:#b8791f; }
  @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
    --bg:#16161a; --fg:#ececea; --muted:#9a9a95; --card:#1e1e23; --line:#2c2c33; --accent:#d69a3c; } }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--fg);
         font:16px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  .wrap { max-width:560px; margin:0 auto; padding:40px 16px 64px; }
  h1 { font-size:1.2rem; margin:0 0 4px; }
  p.sub { color:var(--muted); font-size:.88rem; margin:0 0 24px; }
  label { display:block; font-size:.82rem; font-weight:600; margin:16px 0 6px; }
  input, select, textarea { width:100%; padding:10px 12px; font:inherit; color:var(--fg);
    background:var(--card); border:1px solid var(--line); border-radius:8px; }
  textarea { min-height:120px; resize:vertical; }
  button { margin-top:20px; padding:11px 18px; font:inherit; font-weight:600; cursor:pointer;
    background:var(--accent); color:#fff; border:none; border-radius:8px; }
  #out { margin-top:16px; font-size:.86rem; color:var(--muted); white-space:pre-wrap; }
</style>
</head>
<body>
<div class="wrap">
  <h1>Post a status update</h1>
  <p class="sub">Publishes to the public status page. Each update is kept — the timeline is the point.</p>

  <label for="token">Token</label>
  <input id="token" type="password" autocomplete="off" placeholder="INGEST_TOKEN">

  <label for="title">Title <span style="font-weight:400;color:var(--muted)">(only used when opening a new incident)</span></label>
  <input id="title" type="text" placeholder="Delayed emails and exports">

  <label for="state">State</label>
  <select id="state">
    ${INCIDENT_STATES.map((s) => `<option value="${s}">${INCIDENT_LABEL[s]}</option>`).join("\n    ")}
  </select>

  <label for="message">Message</label>
  <textarea id="message"></textarea>

  <button id="send">Publish</button>
  <div id="out"></div>
</div>
<script>
  var TEMPLATES = ${JSON.stringify(INCIDENT_TEMPLATE)};
  var state = document.getElementById('state');
  var message = document.getElementById('message');
  var out = document.getElementById('out');

  function applyTemplate() { message.placeholder = TEMPLATES[state.value] || ''; }
  state.addEventListener('change', applyTemplate);
  applyTemplate();

  // El token se recuerda solo en esta pestaña: sobrevive a un envio y muere al
  // cerrarla. Nada de localStorage en un dispositivo que puede ser compartido.
  try { document.getElementById('token').value = sessionStorage.getItem('t') || ''; } catch (e) {}

  document.getElementById('send').addEventListener('click', async function () {
    var token = document.getElementById('token').value.trim();
    try { sessionStorage.setItem('t', token); } catch (e) {}
    out.textContent = 'Publishing...';
    try {
      var response = await fetch('/incident', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-status-token': token },
        body: JSON.stringify({
          state: state.value,
          title: document.getElementById('title').value,
          message: message.value
        })
      });
      var body = await response.text();
      out.textContent = response.status + ' ' + body;
      if (response.ok) message.value = '';
    } catch (error) {
      out.textContent = 'Failed: ' + error.message;
    }
  });
</script>
</body>
</html>`;

/**
 * Versión compacta para empotrar en la aplicación, sin título, sin pie y sin
 * fondo propio: hereda el del contenedor.
 *
 * ES OTRO TRABAJO, NO LA MISMA PÁGINA MÁS PEQUEÑA. Dentro de la aplicación, a
 * un usuario con la sesión iniciada le sirve para entender por qué su
 * exportación va lenta. La página de `/` sirve para cuando NO puede entrar —
 * por eso vive fuera, y por eso es la que va en una propuesta comercial o en un
 * correo de incidencia. Empotrar no sustituye a tener la dirección directa.
 */
const embedPage = (snapshot) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Service status</title>
<style>
  :root { --fg:#1a1a18; --muted:#6b6b66; --line:#e6e6e2; --ok:#2f8f5b; --warn:#b8791f; --bad:#c0392b; }
  @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
    --fg:#ececea; --muted:#9a9a95; --line:#2c2c33; --ok:#4caf7d; --warn:#d69a3c; --bad:#e06c5a; } }
  * { box-sizing:border-box; }
  /* Fondo transparente a proposito: el contenedor pone el suyo y no hay un
     rectangulo de otro color flotando dentro de la aplicacion. */
  body { margin:0; background:transparent; color:var(--fg);
         font:15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  .row { display:flex; align-items:center; gap:10px; padding:10px 0; border-top:1px solid var(--line); }
  .row:first-of-type { border-top:none; }
  .dot { width:9px; height:9px; border-radius:50%; flex:none; }
  .dot.operational { background:var(--ok); } .dot.degraded { background:var(--warn); }
  .dot.down { background:var(--bad); } .dot.unknown { background:var(--muted); }
  .head { font-weight:600; display:flex; align-items:center; gap:10px; padding-bottom:8px; }
  .state { margin-left:auto; font-size:.84rem; color:var(--muted); }
  .state.operational { color:var(--ok); } .state.degraded { color:var(--warn); }
  .state.down { color:var(--bad); }
  .note { font-size:.84rem; color:var(--muted); margin:8px 0 0; }
  a { color:inherit; font-size:.8rem; }
</style>
</head>
<body>
  <div class="head"><span class="dot ${snapshot.overall}"></span>${HEADLINE[snapshot.overall] || HEADLINE.unknown}</div>
  ${
    snapshot.incident
      ? `<p class="note"><strong>${escapeHtml(snapshot.incident.title)}</strong><br>${escapeHtml(
          (snapshot.incident.updates[0] || {}).message || ""
        )}</p>`
      : ""
  }
  ${snapshot.components
    .map(
      (component) => `<div class="row">
    <span class="dot ${component.status}"></span>
    <span>${component.name}</span>
    <span class="state ${component.status}">${LABEL[component.status] || component.status}</span>
  </div>`
    )
    .join("\n  ")}
</body>
</html>`;

/* ------------------------------------------------------------------ *
 * Rutas
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * Incidentes escritos a mano
 *
 * El estado automático contesta «¿está arriba?». Un cliente que ve rojo quiere
 * leer otra cosa: qué pasa, a qué le afecta y cuándo vuelven a contarle algo.
 * Eso no lo genera un sondeo, lo escribe una persona.
 *
 * EL VOCABULARIO ES EL ESTÁNDAR DE LA INDUSTRIA (investigating → identified →
 * monitoring → resolved) y no un invento nuestro, por una razón práctica: es el
 * que ya han visto en la página de estado de cualquier proveedor suyo, así que
 * no hay que explicarlo. Y el texto es libre: los cuatro estados dan la forma,
 * la frase la escribe quien sabe qué está pasando.
 * ------------------------------------------------------------------ */

const INCIDENT_STATES = ["investigating", "identified", "monitoring", "resolved"];

const INCIDENT_LABEL = {
  investigating: "Investigating",
  identified: "Identified",
  monitoring: "Monitoring",
  resolved: "Resolved",
};

/** Texto sugerido para cada estado, en inglés porque la página lo está. */
const INCIDENT_TEMPLATE = {
  investigating:
    "We're investigating an issue affecting [component]. We'll post an update within 30 minutes.",
  identified:
    "We've identified the cause and are working on a fix. [What customers can expect meanwhile.]",
  monitoring:
    "A fix has been applied and we're monitoring the results.",
  resolved:
    "This incident has been resolved. [One line on what happened, if useful.]",
};

/**
 * Quién puede empotrar la página.
 *
 * `FRAME_ANCESTORS` es una lista de orígenes separados por espacios. Sin ella no
 * se manda la cabecera y cualquiera puede empotrarla — que para una página de
 * estado pública no es grave, pero acotarlo evita que alguien la monte dentro de
 * una web suya y la haga pasar por propia.
 *
 * `/admin` NO usa esto: va siempre a `'none'`, pase lo que pase en el entorno.
 */
const frameHeaders = (env) =>
  env.FRAME_ANCESTORS
    ? { "content-security-policy": `frame-ancestors ${env.FRAME_ANCESTORS}` }
    : {};

const escapeHtml = (value) =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const activeIncident = async (env) => {
  const incident = await env.DB.prepare(
    "SELECT id, title, state, started_at FROM incidents WHERE resolved_at IS NULL ORDER BY started_at DESC LIMIT 1"
  ).first();
  if (!incident) return null;

  const updates = await env.DB.prepare(
    "SELECT at, state, message FROM incident_updates WHERE incident_id = ? ORDER BY at DESC"
  )
    .bind(incident.id)
    .all();

  return { ...incident, updates: updates.results || [] };
};

/**
 * Publica una actualización de incidente.
 *
 * Abre uno si no hay ninguno abierto, y lo cierra cuando el estado es
 * `resolved`. Deliberadamente NO borra: un incidente resuelto deja su rastro en
 * la tabla, porque el valor de esto para vender no es enseñar que nunca falla
 * nada — es enseñar que cuando falla algo se cuenta y se cierra.
 */
const postIncident = async (request, env) => {
  if (!env.INGEST_TOKEN) return new Response("not configured", { status: 503 });

  const provided =
    request.headers.get("x-status-token") ||
    new URL(request.url).searchParams.get("token");
  if (provided !== env.INGEST_TOKEN) return new Response("unauthorized", { status: 401 });

  let payload;
  try {
    payload = await request.json();
  } catch {
    return new Response("invalid json", { status: 400 });
  }

  const state = String(payload.state || "").toLowerCase();
  const message = String(payload.message || "").trim();

  if (!INCIDENT_STATES.includes(state)) {
    return Response.json({ ok: false, msg: `state must be one of: ${INCIDENT_STATES.join(", ")}` }, { status: 400 });
  }
  if (!message) {
    return Response.json({ ok: false, msg: "message is required" }, { status: 400 });
  }

  const at = new Date().toISOString();
  let incident = await env.DB.prepare(
    "SELECT id FROM incidents WHERE resolved_at IS NULL ORDER BY started_at DESC LIMIT 1"
  ).first();

  if (!incident) {
    // Cerrar algo que no está abierto no crea un incidente fantasma.
    if (state === "resolved") {
      return Response.json({ ok: false, msg: "no open incident to resolve" }, { status: 409 });
    }
    const title = String(payload.title || "Service incident").trim();
    const created = await env.DB.prepare(
      "INSERT INTO incidents (title, state, started_at) VALUES (?, ?, ?) RETURNING id"
    )
      .bind(title, state, at)
      .first();
    incident = created;
  } else {
    await env.DB.prepare(
      `UPDATE incidents SET state = ?, resolved_at = ? WHERE id = ?`
    )
      .bind(state, state === "resolved" ? at : null, incident.id)
      .run();
  }

  await env.DB.prepare(
    "INSERT INTO incident_updates (incident_id, at, state, message) VALUES (?, ?, ?, ?)"
  )
    .bind(incident.id, at, state, message)
    .run();

  return Response.json({ ok: true, incident: incident.id, state });
};

/* ------------------------------------------------------------------ *
 * /ingest — lo que Kuma empuja
 * ------------------------------------------------------------------ */

/**
 * Recibe una notificación webhook de Uptime Kuma y actualiza el componente que
 * corresponda.
 *
 * NO HAY FRENO AL PARPADEO AQUÍ, y es deliberado: Kuma ya lo aplicó antes de
 * mandar nada (dos reintentos de 120 s antes de dar un monitor por caído). Un
 * segundo freno encima solo añadiría minutos al aviso sin quitar ni un falso
 * positivo.
 *
 * TAMPOCO AVISA A TEAMS: Kuma acaba de hacerlo. Ver el comentario de
 * MONITOR_COMPONENT.
 */
const ingest = async (request, env) => {
  if (!env.INGEST_TOKEN) {
    return new Response("ingest not configured", { status: 503 });
  }

  const provided =
    request.headers.get("x-status-token") ||
    new URL(request.url).searchParams.get("token");
  if (provided !== env.INGEST_TOKEN) {
    return new Response("unauthorized", { status: 401 });
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return new Response("invalid json", { status: 400 });
  }

  const monitorName = payload && payload.monitor ? payload.monitor.name : null;
  const component = MONITOR_COMPONENT[monitorName];
  // Se responde 200 a lo que se ignora, no un error: un monitor sin mapear no
  // es un fallo de Kuma, y devolverle un error llenaría SU panel de alertas.
  if (!component) return Response.json({ ok: true, ignored: monitorName || "unknown monitor" });

  const status = kumaStatus(payload.heartbeat ? payload.heartbeat.status : null);
  if (!status) return Response.json({ ok: true, ignored: "pending or maintenance" });

  const at = new Date().toISOString();

  // El estado ANTERIOR de este monitor, leido antes de pisarlo. Es lo unico que
  // convierte una sucesion de avisos en un historial: sin esto solo queda el
  // ultimo valor, que es lo que habia hasta ahora.
  const anterior = await env.DB.prepare(
    "SELECT status FROM monitor_state WHERE monitor = ?"
  )
    .bind(monitorName)
    .first();

  await env.DB.prepare(
    `INSERT INTO monitor_state (monitor, component, status, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(monitor) DO UPDATE SET
       component = excluded.component,
       status = excluded.status,
       updated_at = excluded.updated_at`
  )
    .bind(monitorName, component, status, at)
    .run();

  // Solo si CAMBIA. Kuma ya solo avisa en los cambios, pero un reintento suyo
  // repetiria el mismo aviso y duplicaria la fila, y un duplicado en una tabla
  // de transiciones no es ruido: parte un tramo en dos y desplaza el calculo.
  if (!anterior || anterior.status !== status) {
    await env.DB.prepare(
      "INSERT INTO monitor_events (monitor, component, at, from_status, to_status) VALUES (?, ?, ?, ?, ?)"
    )
      .bind(monitorName, component, at, anterior ? anterior.status : null, status)
      .run();
  }

  const rows = await env.DB.prepare(
    "SELECT status FROM monitor_state WHERE component = ?"
  )
    .bind(component)
    .all();
  const derived = componentFromMonitors(rows.results || []);

  const previous = await env.DB.prepare(
    "SELECT status FROM component_state WHERE component = ?"
  )
    .bind(component)
    .first();

  const changed = !previous || previous.status !== derived;

  await env.DB.prepare(
    `INSERT INTO component_state (component, status, failures, since, updated_at)
     VALUES (?, ?, 0, ?, ?)
     ON CONFLICT(component) DO UPDATE SET
       status = excluded.status,
       since = CASE WHEN component_state.status = excluded.status
                    THEN component_state.since ELSE excluded.since END,
       updated_at = excluded.updated_at`
  )
    .bind(component, derived, at, at)
    .run();

  if (changed) {
    await env.DB.prepare(
      "INSERT INTO events (component, at, from_status, to_status, detail) VALUES (?, ?, ?, ?, ?)"
    )
      .bind(component, at, previous ? previous.status : null, derived, `kuma: ${monitorName} ${status}`)
      .run();
  }

  return Response.json({ ok: true, component, status: derived, monitor: monitorName });
};

/** Se exportan las piezas puras para poder probarlas: son las que deciden lo que
 *  ve un cliente, y equivocarse ahí es anunciar caídas que no existen. */
export {
  INCIDENT_STATES,
  INCIDENT_TEMPLATE,
  escapeHtml,
  nextState,
  CHECKS,
  COMPONENTS,
  PUBLISHED,
  FAILURES_BEFORE_DOWN,
  publishedStatus,
  overallOf,
  STALE_AFTER_MS,
  MONITOR_COMPONENT,
  kumaStatus,
  componentFromMonitors,
  uptimeFromTransitions,
  MONITOR_HISTORY_DAYS,
};

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runChecks(env));
  },

  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (error) {
      // Sin esto, una excepción se convierte en el error 1101 de Cloudflare: una
      // página blanca sin una sola pista, ni en la respuesta ni en los logs.
      // Para un vigilante eso es lo peor que puede pasarle — el unico sitio al
      // que alguien mira cuando algo falla, fallando en silencio.
      console.log(`fetch failed on ${new URL(request.url).pathname}: ${error && error.stack ? error.stack : error}`);
      return new Response(
        JSON.stringify({ ok: false, msg: "status worker error", detail: String(error && error.message ? error.message : error) }),
        { status: 500, headers: { "content-type": "application/json" } }
      );
    }
  },
};

const route = async (request, env) => {
    const url = new URL(request.url);

    if (url.pathname === "/ingest") {
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      return ingest(request, env);
    }

    if (url.pathname === "/incident") {
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      return postIncident(request, env);
    }

    // Datos del historial interno. Van detras del token porque nombran los
    // workers uno a uno, y eso es arquitectura, no estado de cara al cliente.
    if (url.pathname === "/api/history.json") {
      return historyJson(request, env);
    }

    if (url.pathname === "/history") {
      return new Response(historyPage(), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          // Como `/admin`: tiene un campo de token, asi que nunca empotrable.
          "content-security-policy": "frame-ancestors 'none'",
        },
      });
    }

    if (url.pathname === "/admin") {
      return new Response(adminPage(), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          // NUNCA empotrable, y esta sí es una cabecera que importa: es la única
          // página con un campo de token. Dentro del iframe de otro, un
          // formulario de credenciales es un robo esperando a ocurrir.
          "content-security-policy": "frame-ancestors 'none'",
        },
      });
    }

    if (url.pathname === "/embed") {
      const snapshot = await buildSnapshot(env);
      return new Response(embedPage(snapshot), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "public, max-age=30",
          ...frameHeaders(env),
        },
      });
    }

    if (url.pathname === "/api/status.json") {
      const snapshot = await buildSnapshot(env);
      return Response.json(snapshot, {
        headers: { "cache-control": "public, max-age=30", "access-control-allow-origin": "*" },
      });
    }

    // Sondeo del propio Worker — y ahora dice algo.
    //
    // Antes devolvia "ok" mientras el proceso respondiera, que es exactamente lo
    // que fallo el 2026-09-28: el cron llevaba horas muerto por cuota agotada,
    // `/healthz` seguia en verde, y nadie se entero. Un vigilante sin vigilante
    // es un vigilante hasta que se rompe.
    //
    // Ahora informa de la EDAD del ultimo sondeo y responde 503 si es mayor que
    // la ventana de caducidad, para que Kuma pueda avisarnos desde dentro de la
    // VM -- que es la unica pieza que sigue viva si esto se cae.
    if (url.pathname === "/healthz") {
      // No puede lanzar: si la base no contesta -- cuota agotada, por ejemplo --
      // eso ES el diagnostico, y tiene que salir como 503 legible y no como una
      // excepcion. Esta ruta es la que alguien sondea para saber si confiar en
      // el resto de la pagina.
      try {
        const last = await env.DB.prepare("SELECT MAX(updated_at) AS at FROM component_state").first();
        const ageMs = last && last.at ? Date.now() - Date.parse(last.at) : null;
        const stale = ageMs === null || ageMs > STALE_AFTER_MS;
        return Response.json(
          {
            ok: !stale,
            lastCheckAt: last ? last.at : null,
            ageSeconds: ageMs === null ? null : Math.round(ageMs / 1000),
          },
          { status: stale ? 503 : 200, headers: { "cache-control": "no-store" } }
        );
      } catch (error) {
        return Response.json(
          { ok: false, reason: "state unreadable", detail: String(error && error.message ? error.message : error) },
          { status: 503, headers: { "cache-control": "no-store" } }
        );
      }
    }

    if (url.pathname === "/") {
      const snapshot = await buildSnapshot(env);
      return new Response(page(snapshot), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "public, max-age=30",
          ...frameHeaders(env),
        },
      });
    }

    return new Response("Not found", { status: 404 });
};
