# Vigilante externo y página de estado

Worker de Cloudflare que sondea el servicio **desde fuera de la red**, guarda el
historial en D1, avisa a Teams cuando cambia el estado, y sirve la página de
estado.

Diseño y motivos: `DESIGN_monitoring_uptime_kuma.md` §7.4 y §8.
Runbook de la parte interna (Uptime Kuma): `DEPLOY.md` § Monitoreo.

---

## Qué cubre esto que Kuma no puede

Kuma corre **dentro** de la VM, así que hay dos cosas que no puede hacer, y no
por configuración:

1. **Sondear `https://db.devitrak.net`.** Hairpin NAT: desde la propia máquina la
   petición sale a la IP pública y el cortafuegos no la devuelve. La cadena
   externa —DNS, TLS, IIS— es invisible desde dentro.
2. **Avisar si la VM se apaga.** El vigilante se apagaría con ella.

Este Worker cierra las dos. Y al vivir fuera, es lo único que puede sostener una
página de estado pública: sigue respondiendo el día que el servidor no responde,
que es el único día en que alguien la mira.

## Lo que Kuma le cuenta: `POST /ingest`

Un worker de la cola parado **no se ve desde fuera**: `/ready` comprueba MySQL,
Mongo, Redis y el worker de Go, y los tres workers de Node no están en esa lista.
Kuma sí lo ve, porque no sondea — espera un latido.

Por eso **Kuma es el sensor y este Worker el publicador**: Kuma manda una
notificación webhook a `/ingest` cada vez que uno de sus monitores cambia de
estado, y de ahí sale el componente **Background jobs**.

### Configurarlo en Kuma

*Settings → Notifications → Setup Notification*:

| Campo | Valor |
|---|---|
| Notification Type | `Webhook` |
| Friendly Name | `Status page (Cloudflare)` |
| Post URL | `https://devitrak-status.<subdominio>.workers.dev/ingest` |
| Request Body | `application/json` (el preestablecido) |
| Additional Headers | `{"x-status-token": "<el secreto INGEST_TOKEN>"}` |

Y **asignarla solo a los monitores que deben publicarse** (*Edit* de cada
monitor → *Notifications*), no a todos: los de la API y las dependencias los
sondea este Worker por su cuenta.

El secreto se pone con `wrangler secret put INGEST_TOKEN`. Sin él, `/ingest`
responde `503`; con un token que no coincide, `401`.

### Tres decisiones del diseño

**No hay freno al parpadeo en `/ingest`.** Kuma ya lo aplicó: dos reintentos de
120 s antes de dar un monitor por caído. Un segundo freno solo añadiría minutos
al aviso sin quitar un solo falso positivo.

**`/ingest` no avisa a Teams.** Kuma acaba de hacerlo. Si notificara también,
cada incidente llegaría dos veces al canal y en una semana nadie los leería.

**Un monitor que no esté en `MONITOR_COMPONENT` se ignora**, y se responde `200`
(no un error, que llenaría el panel de Kuma de alertas). Crear un monitor nuevo
en Kuma **no puede** cambiar por accidente lo que ven los clientes: para
publicar algo hay que añadirlo al mapa, que es una decisión y deja rastro.

### Un worker parado es `degraded`, no `down`

La cola es durable —`claimOne` reclama de forma atómica y `recoverStale` rescata
lo que quedó a medias—, así que el trabajo **no se pierde, se retrasa**. Decirle
a un cliente que está «caído» algo que solo va con retraso es exagerar, y una
página que exagera se deja de mirar igual que una que miente.

### La limitación que hay que conocer

Lo que llega por `/ingest` **no caduca**, al contrario que lo sondeado. Tiene que
ser así: Kuma solo habla cuando algo cambia, y un sistema sano puede pasar
semanas en silencio; caducarlo pondría el componente en «sin datos» justo por ir
todo bien.

La contrapartida: **si Kuma dejara de funcionar con la VM en pie, este
componente se quedaría congelado en su último valor.** Esa clase de fallo la
cubren los sondeos de `/health` y `/ready`, no esto. Si algún día molesta, la
salida es un aviso periódico de «Kuma sigue vivo» y aplicarle caducidad.

### Sembrar el primer estado

Como Kuma solo notifica en los cambios, un sistema que ya está sano **nunca
mandará nada**, y el componente se quedaría en `unknown` para siempre. Después de
configurar la notificación, y **solo si los monitores están en verde en Kuma**,
se siembra a mano una vez por monitor:

```bash
curl -X POST https://devitrak-status.<subdominio>.workers.dev/ingest \
  -H "x-status-token: <INGEST_TOKEN>" -H "content-type: application/json" \
  -d '{"monitor":{"name":"Delete worker"},"heartbeat":{"status":1}}'
```

---

## Los dos orígenes del dashboard (`DVK-ADMIN-2026-002`)

Además de la API, el Worker sondea los dos orígenes del dashboard:

| Variable | Origen | Se publica |
|---|---|---|
| `ADMIN_ORIGIN` | `https://admin.devitrak.net` | No |
| `OPS_ORIGIN` | `https://ops.devitrak.net` | No |

**Por qué lo hace este Worker y no un check del propio dashboard.** El
2026-11-23 los dos orígenes devolvieron `500` en frío mientras su *service
worker* seguía sirviendo la aplicación desde la precaché: todo el que tenía la
pestaña abierta vio una aplicación que funcionaba. Una comprobación hecha
**desde un navegador no podía ver esa caída**. Esta sale de un servidor, sin
caché y sin service worker, que es el punto entero.

La otra mitad es la cadencia. El equipo del dashboard midió que GitHub Actions
honra **~1 de cada 60 ejecuciones programadas** —ocho en 3,4 días con un cron de
cada 10 minutos—, así que un check suyo en Actions habría corrido tres veces al
día prometiendo una ventana de veinte minutos. Este Worker corre **cada minuto**.

### Lo que esto NO es

`admin`, `ops` y `db` resuelven los **tres a `108.18.55.2`** y los sirve el mismo
`openresty` (medido el 2026-12-01). **No son tres caminos independientes:** un
fallo del proxy se los lleva a la vez, y entonces estas dos filas no dicen nada
que no dijera ya el sondeo de `/health`.

Lo que **sí** añaden es el fallo de la *aplicación* —el `500` en frío del
2026-11-23— que `/health` de la API no ve, porque no es la misma aplicación.
Conviene tenerlo escrito: si mañana el dashboard se mueve a un CDN propio, estas
dos filas pasan a cubrir bastante más de lo que cubren hoy.

### Se vigilan, pero no se publican

Llevan `publish: false` en `COMPONENTS`. Entran en el sondeo, en el historial y
en el aviso a Teams, y **no aparecen** en la página pública ni en
`/api/status.json`, ni cuentan para el titular que calcula `overallOf`.

Vigilar algo y publicarlo son dos decisiones distintas. Publicar «Admin
dashboard» cambia lo que ve un cliente y es una decisión aparte — razonable, por
cierto: hoy un cliente que no puede abrir el dashboard lee «All systems
operational». Pero se toma a propósito, no de rebote al añadir un sondeo.

### Una variable que falta apaga el sondeo en silencio

Un componente sin su variable de origen **se salta**, y es deliberado:
`fetch("undefined/")` lanza, el fallo se guardaría como `down` y a los dos
minutos el canal recibiría la caída de algo que nadie llegó a configurar.

La contrapartida es que **borrar una línea de `wrangler.toml` no rompe nada
visible: simplemente se deja de vigilar.** Por eso `test/statusWorker.test.js`
comprueba que las dos variables siguen ahí.

### Evidencia de cierre

Lo que cierra el hallazgo no es un merge en este repositorio, sino dos cosas que
se sacan del propio Worker:

**1. La cadencia real.** Cada ronda deja una fila en `checks`, así que el
historial *es* la prueba:

```bash
wrangler d1 execute devitrak-status --remote --command \
  "SELECT component, COUNT(*) AS rondas, MIN(at), MAX(at)
     FROM checks WHERE component IN ('admin_dashboard','ops_console')
      AND at >= date('now','-1 day') GROUP BY component"
```

Con el cron de cada minuto son ~1.440 por componente y día. El agregado
`daily_uptime` lleva la misma cuenta por día, ya resumida.

**2. Un simulacro que enseñe cada paso.** Apuntar `ADMIN_ORIGIN` a una URL que
devuelva `500`, desplegar, y seguir las dos rondas en vivo:

```bash
wrangler tail                       # dejarlo abierto
# ronda 1 → failures=1, NO se publica ni se avisa
# ronda 2 → status=down, fila en `events`, tarjeta en Teams
```

Y restaurar la variable: la recuperación es inmediata, un solo sondeo bueno
basta. **Ojo:** mientras dure el simulacro el aviso es real y llega al canal de
verdad; avisar antes a quien lo lea.

Lo que el Worker **no** puede hacer es un *replay* contra el 2026-11-23: no
guarda respuestas, guarda estados, y aquel día no estaba vigilando estos dos
orígenes. Lo que sí se puede afirmar, y está en los tests, es que un `500` en
`/` se traduce a `down` tras dos rondas y que eso dispara la tarjeta de Teams.

### Lo que sigue siendo del dashboard

`deploy-check.yml` **se queda**. Contesta «¿produce lo que publicamos?», que es
otra pregunta, y este Worker no debe contestarla: aquí no se sabe qué commit
debería estar sirviéndose.

---

## Desplegar

```bash
cd cloudflare/status-worker
npm install -g wrangler        # o npx wrangler en cada comando
wrangler login

# 1. La base
wrangler d1 create devitrak-status
#    → copiar el database_id que imprime y pegarlo en wrangler.toml

# 2. El esquema (tambien al AÑADIR tablas: `monitor_events` es nueva)
wrangler d1 execute devitrak-status --remote --file=./schema.sql

# 3. El webhook de Teams, como SECRETO (lleva la firma `sig=`)
wrangler secret put TEAMS_WEBHOOK_URL

# 4. Publicar
wrangler deploy
```

Los orígenes vigilados (`TARGET_ORIGIN`, `ADMIN_ORIGIN`, `OPS_ORIGIN`) van en
`[vars]` de `wrangler.toml`, no como secretos: son URLs públicas.

Al terminar responde en `https://devitrak-status.<subdominio>.workers.dev`.
Para el dominio propio (`status.devitrak.net`), añadir una ruta al Worker desde
el panel de Cloudflare; **no hace falta tocar nada del servidor**.

> **Pero sí del dashboard, y ahí sí muerde.** Esa URL está escrita a mano en
> cuatro sitios de `testing-admin-dashboard`: `src/hooks/useServiceStatus.js`
> (el `fetch` y `STATUS_PAGE_URL`), `src/config/securityHeaders.js` y su test.
> La de `securityHeaders.js` entra en la **CSP**: si la URL cambia y la CSP no,
> el navegador bloquea la petición y la página de estado se queda muda **sin
> error visible**, solo una violación en consola. Cambiar las dos a la vez, o
> mejor, que el dashboard lea el origen de una variable de entorno.

### Comprobar

```bash
curl https://devitrak-status.<subdominio>.workers.dev/healthz        # ok
curl https://devitrak-status.<subdominio>.workers.dev/api/status.json
```

El cron tarda un minuto en la primera ronda: hasta entonces los componentes
salen como `unknown`, que es honesto — no hay datos todavía, y eso es distinto
de estar bien.

Para no esperar:

```bash
wrangler tail                                   # ver la ronda en vivo
```

---

## Rutas

| Ruta | Qué es |
|---|---|
| `/` | La página de estado |
| `/api/status.json` | El snapshot público, en JSON |
| `/healthz` | Sondeo del propio Worker, para poder vigilar al vigilante |
| `/history` | Historial interno de workers y servidores. Pide token |
| `/api/history.json` | Sus datos. **Exige** el token (`x-status-token`) |

---

## El historial interno: `/history`

La página pública contesta «¿está arriba?». Esta contesta **«¿cuántas veces se
paró el DeleteWorker en octubre?»**, que hasta ahora no se podía responder.

### Por qué no se podía

`monitor_state` tiene `PRIMARY KEY (monitor)`: cada aviso de Kuma **pisaba** al
anterior y solo quedaba el estado actual. Y `events` guarda la transición del
**componente** (`background_jobs` entero), no la de cada worker, así que si caía
el de correo y después el de borrados, **el segundo no dejaba rastro** — el
componente ya estaba en rojo.

La tabla `monitor_events` lo arregla: una fila por **cambio** de cada monitor.

### Transiciones, no muestras

Es la decisión que lo hace barato y además más exacto. Kuma solo habla cuando
algo cambia, así que se conoce el **instante** de cada cambio y el tiempo entre
dos de ellos es tiempo cierto. Un muestreo por minuto solo puede decir «en algún
momento de este minuto», y cuesta 1.440 filas al día por monitor.

Un worker que cae una vez por semana deja **104 filas al año**. Por eso la
retención son **400 días** (`MONITOR_HISTORY_DAYS`) y no los 90 de `checks`:
trece meses y medio permiten comparar un mes contra el mismo mes del año
pasado. La poda existe solo por el caso patológico de un monitor que parpadee.

### Sin dato no es 100 %

`uptimeFromTransitions` devuelve `unknown` cuando no sabe con qué estado entra la
ventana, y la página pinta `--`. Es la misma regla que ya aplica
`publishedStatus` con los estados caducados: **un monitor del que no hay dato no
es un monitor perfecto**, y una página que redondea hacia arriba lo que no sabe
deja de valer el día que alguien la contrasta.

### Por qué va detrás del token

Esta página dice «Delete worker» y «Email worker». La pública dice «Background
jobs» **a propósito**, para no publicar el mapa de la arquitectura (§8.1). Así
que los datos van autenticados como `/incident`, y el HTML es un cascarón sin
nada dentro: el navegador los pide con el token que teclea quien mira. Un test
comprueba que el secreto no acaba en el HTML, porque esa página **se sirve sin
autenticar**.

### El historial empieza el día del despliegue

No hay vuelta atrás: lo anterior solo existe dentro de Kuma, en su SQLite, con
**60 días** de retención (*Settings → Monitor History*). Si se quiere ese pasado,
hay que volcarlo una vez — y **agregado por hora, no en crudo**: 11 monitores ×
60 días × 1 por minuto son ~950.000 filas, contra un límite gratuito de 100.000
escrituras al día en D1. El fichero no se copia a pelo, que lo tiene abierto un
servicio: `VACUUM INTO`.

### Lo que esta página NO cubre

Lo mismo que `/ingest`: si Kuma dejara de funcionar con la VM en pie, sus
monitores se quedan congelados en su último valor y aquí se vería un tramo verde
que en realidad es silencio. Esa clase de fallo la cubren los sondeos de
`/health` y `/ready`, que son de este Worker y no dependen de Kuma.

---

## Las tres decisiones que están cocidas en el código

**1. Solo se publica lo que construye `buildSnapshot`.** Es el único sitio donde
se decide qué sale a internet. Los sondeos guardan un campo `detail` que puede
llevar mensajes de error, y **nunca se publica**: si un dato no está en el
snapshot, no hay forma de que llegue a la página.

**2. Componentes de negocio, no dependencias.** La página dice «Core services»,
no «Redis» ni «PlanetScale». Un cliente no sabe qué es Redis ni tiene por qué —
y ese vocabulario además evita publicar el mapa de la arquitectura y de quién
dependemos.

**3. Subir es inmediato, bajar cuesta dos fallos seguidos.**
(`FAILURES_BEFORE_DOWN`). Anunciar una recuperación de más dura un minuto;
anunciar una caída de más quema la credibilidad de la página, que es lo único
que la hace valer para vender.

---

## Antes de enlazarla en material comercial

De `DESIGN_monitoring_uptime_kuma.md` §8.3, y conviene releerlo entero:

- **Tiene que ponerse en rojo cuando toque.** Una página siempre verde la
  descubre el primer cliente que sí notó la caída.
- **El historial empieza el día uno.** Arráncala pronto aunque no la enlaces.
- **Falta poder escribir mensajes de incidente a mano.** Hoy el estado es
  automático; un cliente que ve rojo quiere leer «estamos investigando, afecta a
  los correos, actualizamos en 30 min». La tabla `events` está preparada para
  sostenerlo, pero la escritura manual no está construida.
- **Decidir si se publica el porcentaje.** Ahora mismo se publica el de 90 días.
  Es un número del que luego respondes; quitarlo es borrar una línea de la
  plantilla.

## Pendiente de decidir: `/ready` es público

`https://db.devitrak.net/ready` responde **sin autenticación** desde internet, y
su cuerpo lleva `localhost:7453`, los nombres de las dependencias, el `pid` y el
tiempo de arranque — justo la lista de §8.1 de lo que no debe publicarse. O sea
que hoy hay más detalle expuesto del que tendría la página de estado.

Este Worker **necesita** llegar a `/ready` desde fuera, así que hay tres salidas
y ninguna es gratis:

1. Dejarlo como está y aceptar la exposición.
2. Recortar el cuerpo para llamadas no autenticadas (mantener `status`, quitar
   `checks` y `pid`) — el Worker se apañaría con `status`.
3. Exigir una cabecera compartida solo para el detalle, y dársela al Worker como
   secreto.

La 2 es la que menos mueve y la que más quita. Requiere tocar
`helpers/readiness.js` y `routes/health.js`, así que es decisión aparte.

---

## Empotrar el estado dentro de la aplicación

`GET /embed` sirve una versión compacta —sin título, sin pie y con fondo
transparente— pensada para un `<iframe>`:

```html
<iframe src="https://devitrak-status.<subdominio>.workers.dev/embed"
        title="Service status" style="width:100%;height:210px;border:0"
        loading="lazy"></iframe>
```

### La distinción que hay que entender

**Un iframe en el frontend está bien. Un proxy en el backend, no.**

En un iframe es el **navegador del usuario** quien pide la página al Worker: la
aplicación no participa, así que el estado no queda detrás de lo que vigila. Si
en cambio se sirviera desde una ruta de Node o de IIS (`db.devitrak.net/status`),
el día que la API se caiga **la página que debe explicarlo se cae con ella**, que
es exactamente lo que este diseño lleva evitando desde el principio.

Y son **dos trabajos distintos**, no la misma página en dos tamaños:

| | Para qué |
|---|---|
| `/embed` dentro de la app | Un usuario con sesión entiende por qué su exportación va lenta |
| `/` en su dirección propia | Para cuando **no puede entrar**. Es la que va en una propuesta comercial y en un correo de incidencia |

Empotrar **no sustituye** a publicar la dirección directa.

### Quién puede empotrarla

La variable `FRAME_ANCESTORS` de `wrangler.toml` acota los orígenes permitidos:

```toml
FRAME_ANCESTORS = "https://app.devitrak.net https://dashboard.devitrak.net"
```

Sin ella no se manda la cabecera y cualquiera puede empotrarla — para una página
pública no es grave, pero acotarlo evita que alguien la monte dentro de una web
suya y la haga pasar por propia.

> `/admin` va **siempre** a `frame-ancestors 'none'`, pase lo que pase en el
> entorno: es la única página con un campo de token, y un formulario de
> credenciales dentro del iframe de otro es un robo esperando a ocurrir.

### La alternativa, si se quiere que parezca nativo

`GET /api/status.json` ya responde con `access-control-allow-origin: *`, así que
el dashboard puede leerlo y pintarlo con sus propios componentes. Es más trabajo
de frontend, pero evita el iframe entero: nada de alturas fijas, ni de temas que
no casan, ni de dos barras de desplazamiento.
