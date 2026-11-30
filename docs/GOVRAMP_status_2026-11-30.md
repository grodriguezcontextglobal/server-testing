# GovRAMP — estado del servidor y plan de ejecución

> **Fecha:** 2026-11-30 · **Alcance:** API Devitrak (Node + Go worker), VMs de producción DEVITRACKDB y DEVITRACKAPP
> **Base:** [`docs/POAM.md`](POAM.md), fecha de estado 2026-11-16, revisado el 2026-11-25
> **Medido contra:** `origin/main` en `04d0e45` (2026-11-26), no contra el árbol de trabajo local
> **Anterior:** `GOVRAMP_status_2026-11-25.md`
> Lo que no se pudo verificar desde el repositorio va marcado como **sin verificar**.

---

## 1. Resumen

Desde la revisión del 2026-11-25 entraron **10 commits a `main`**, y uno de ellos cambia
de verdad el cuadro: el barrido de SI-11. **Desde el 2026-11-26 no ha entrado nada a
`main`**, y el trabajo del 2026-11-27 sigue en `release/observabilidad` sin PR abierto.

Lo que vería un evaluador hoy:

- **Un hallazgo alto nuestro, APP-2026-001, vence en 16 días y su hito de hoy se
  incumple.** El inventario está hecho; falta la parte que depende de los proveedores.
- **APP-2026-013 pasó de "sin empezar" a prácticamente barrido** en un solo día, nueve
  días antes de su hito — y el POA&M todavía dice lo contrario.
- **El resumen del POA&M cuenta 23 abiertos; son 25.**
- Tres de los cuatro altos no los cerramos nosotros, y siguen sin compromiso con fecha
  de IT Masters.

---

## 2. El reloj: 16 días

| Hallazgo | Control | Responsable | Vence | Situación real |
|---|---|---|---|---|
| **APP-2026-001** · servicios externos sin documentar | SA-9 | **Devitrak** | 2026-12-16 | Inventario hecho; **hito del 2026-11-30 incumplido** |
| IM-2026-001 · RDP abierto a internet | AC-17, AC-7 | IT Masters | 2026-12-16 | Sin compromiso con fecha |
| IM-2026-002 · sin bloqueo de cuenta ni longitud mínima | AC-7, IA-5 | IT Masters | 2026-12-16 | Hito del 2026-12-02 en dos días, sin señal |
| IM-2026-003 · vSphere sin licencia | SI-2, RA-5 | IT Masters | 2026-12-16 | Sin fecha de migración a Proxmox |

---

## 3. Remedido, no repetido

### APP-2026-013 · errores internos al cliente (SI-11) — **el hito del 2026-12-05 está cumplido**

| | POA&M 11-16 | revisión 11-25 | **hoy 11-30** |
|---|---|---|---|
| `JSON.stringify(error)` | 19 | 19 | **0** |
| `msg: error` en crudo | — | 245 | **14** |
| archivos afectados | 52 | 41 | **13** |

`helpers/errorResponder.js` (commit `06bc109`) más el barrido de `controller/` y
`mysql/controllers/` (`2c956fe`, `146abd4`, `b42289d`). Los dos `JSON.stringify(error)`
que quedan en el árbol son **comentarios** en `controller/receiver.js:256` y en la
cabecera del propio `errorResponder.js`, no respuestas.

De los 14 `msg: error` restantes, la mayoría no son fuga del motor: seis son
`error.message` propio, dos son `error.response.data` de axios y dos están en
comentarios. **Quedan ~8 sitios reales por mirar uno a uno**, no 245.

Esto adelanta el hito del 2026-12-05 y se come buena parte del de 2027-01-15. **La ficha
del POA&M no lo refleja**: su fila "Medición 2026-11-25" sigue diciendo que no está
empezado.

### APP-2026-014 · CORS con `localhost` — avance parcial, el núcleo sigue abierto

`login.microsoftonline.com` retirado el 2026-11-26 (`f5260b9`). **Los tres `localhost`
siguen en `config/cors.js`**, atados por diseño al día del encendido de la cookie en el
dashboard. Es la decisión correcta, pero la fecha la pone el dashboard y no la tenemos.

### APP-2026-002 · retención de logs — causa raíz corregida, falta medir

`f5260b9` arregló lo que de verdad fallaba: ocho procesos rotando los mismos archivos
con contadores independientes. Ahora hay una serie por proceso, 10 MB × 12. **El hito de
hoy —"ventana medida tras el despliegue"— no se puede cumplir porque el despliegue no ha
ocurrido.**

---

## 4. El POA&M no coincide con la realidad en cuatro puntos

| Qué dice | Qué es |
|---|---|
| APP-2026-013 "no está empezado", 19 + 245 | Barrido: 0 + 14, hito del 12-05 cumplido |
| "Cuatro altos, dieciocho moderados y uno bajo → 23 abiertos" | **25 abiertos**: APP-2026-015 (Moderado) y APP-2026-016 (Bajo) tienen ficha pero **no están en la tabla resumen** |
| APP-2026-002, hito "rotación corregida" tachado | Correcto, pero el siguiente hito depende de un despliegue que no se ha hecho |
| APP-2026-008, 17 de 28 en el título | La ficha ya dice 19 de 30 en DEVITRACKDB y 21 de 30 en DEVITRACKAPP |

---

## 5. Puntos ciegos

| Qué | Por qué está ciego |
|---|---|
| **Qué corre en producción** | `logs/releases.jsonl` no está en el repositorio y la VM no es alcanzable desde aquí. El barrido SI-11, la rotación de logs y `offboardedAt` **están en git, no necesariamente en producción** |
| **APP-2026-003 (MFA)** | Último dato del 2026-11-16: 47 activas, 38 sin MFA. `scripts/mfa-coverage.js` no se ha vuelto a correr |
| **APP-2026-007** | Sigue sin escaneo de vulnerabilidades de las VMs: todo este POA&M sale de revisión manual |
| **IT Masters** | Sin respuesta con fecha a los puntos 2 a 10 del correo de seguimiento |
| **Dependencias** | 3 PRs de Dependabot abiertos hoy, dos de ellos de versión mayor (#130 mongoose 8→9, #128 express-validator 6→7) |

---

# Plan de acción — lo que está a nuestro alcance

Solo tareas de Devitrak. Lo de IT Masters va al final, en un apartado aparte, porque no
se ejecuta: se reclama.

## Tanda 0 — vencidas o venciendo hoy (ejecutar ya)

| # | Tarea | Hallazgo | Hecho significa | Coste |
|---|---|---|---|---|
| **0.1** | Rellenar la tabla §5 de [`SA9_external_services.md`](SA9_external_services.md) con el estado publicado de los **nueve** proveedores: autorización FedRAMP/GovRAMP, SOC 2 Type II, región, enlace, fecha de consulta y controles heredados | **APP-2026-001 (Alto)** | Nueve filas completas con enlace y fecha. Cada proveedor sin autorización abre su propia entrada en el POA&M con alternativa evaluada | 4–6 h, documental |
| **0.2** | Leer a dónde apunta `INVENTORY_IMPORT_WEBHOOK_URL` (`controller/document.js:1792`) en el `.env` de la VM | APP-2026-001 | Si es externo, entra como servicio nº 10 en la tabla; si es interno, queda registrado por qué no | 15 min |
| **0.3** | Decidir Twilio: borrar `controller/twilio.js` y `routes/twilio.js`, quitar `TWILIO_ACCOUNT_SID` y `TWILIO_AUTH_TOKEN` del `.env` y **revocar las credenciales en Twilio** | APP-2026-001 | Ruta nunca montada, credenciales vivas sin tráfico legítimo con el que comparar. Suite en verde tras el borrado | 1 h |
| **0.4** | **PR `release/observabilidad` → `main` y desplegar.** Arrastra el barrido SI-11, la rotación de logs por proceso y `offboardedAt` | APP-2026-013, 002, 016 | `logs/releases.jsonl` con la entrada nueva y etiqueta `deploy-*`. Sin esto, tres hallazgos están arreglados solo en git | 1 h + ventana |
| **0.5** | Desactivar la cola de impresión en las dos VMs y parar Docker en DEVITRACKAPP | APP-2026-009 | `Get-Service Spooler` en `Stopped`+`Disabled` en las dos; Docker parado. Hito era hoy | 30 min |

**0.1 es la prioridad absoluta de la semana.** Es el único alto que depende solo de
nosotros y es el que un evaluador mira primero, porque es documental: o está o no está.

## Tanda 1 — semana del 1 al 5 de diciembre

| # | Tarea | Hallazgo | Hecho significa |
|---|---|---|---|
| **1.1** | Actualizar el POA&M con los cuatro desajustes de §4: medición nueva de APP-2026-013, APP-2026-015 y 016 a la tabla resumen, recuento a 25, hitos cumplidos de 002 y 008 | Todos | Un documento que se puede entregar sin acompañarlo de explicaciones |
| **1.2** | Medir la ventana real de logs tras el despliegue de 0.4 | APP-2026-002 | Días cubiertos por serie, anotados en la ficha. **Depende de 0.4** |
| **1.3** | Re-correr en la VM `mfa-coverage.js`, `staff-inactivity.js` y `super-user-access.js --list`; guardar en `logs\evidence\` | APP-2026-003 | Número de hoy en el POA&M en vez del del 11-16 |
| **1.4** | Revisar los 3 PRs de Dependabot (#128 express-validator 6→7 y #130 mongoose 8→9 son mayores: cambian API) | RA-5, SI-2 | Mergeados o con motivo escrito en `POAM_dependencias.md` |
| **1.5** | Cerrar los ~8 sitios reales que quedan de `msg: error` | APP-2026-013 | Medición de cierre; la ficha pasa a "en remediación avanzada" con número |

## Tanda 2 — hitos comprometidos para el 2026-12-15

Seis hitos caen el mismo día. En orden de lo que más pesa en una evaluación:

| # | Tarea | Hallazgo | Nota |
|---|---|---|---|
| **2.1** | Diagrama de flujo de datos del SSP a partir de §3 del SA-9 | APP-2026-001 | Vence el **12-16**, junto con el hallazgo |
| **2.2** | `CONSUMER_TOKEN_MODE` y `RECEIPT_PUBLIC_READ_MODE` a `enforce` | APP-2026-004 | Necesita 7 días de registros **posteriores** al despliegue de 0.4: la medición cae ~12-12. Si 0.4 se retrasa, este hito se cae con él |
| **2.3** | Clasificar las 47 cuentas en reales, de prueba y abandonadas; revisar la cuenta de prueba que administra una compañía con nombre de colegio real | APP-2026-003 | Depende de 1.3 |
| **2.4** | Alertas de seguridad sobre el audit trail: tarea cada 15 min, modos `off`/`warn`/`enforce`, umbrales configurables, sobre la cola de correo existente | APP-2026-006 | Implementado y con tests; desplegar en enero |
| **2.5** | `CIS-16` (cifrado RDP a nivel 3) y `CIS-08` (protección de LSA) aplicados en ventana, con vuelta atrás | APP-2026-008 | Verificar entre tandas que RDP sigue accesible |
| **2.6** | Auditoría de creación de procesos (4688) + registro de seguridad de 20 MB a 192 MB en las dos VMs | APP-2026-002 | Se puede hacer en la misma ventana que 2.5 |
| **2.7** | Script de mudanza a `C:\Services\devitrak` con cuenta de servicio, probado con `-WhatIf` | APP-2026-005 | Solo el script y la prueba; la aplicación es de enero |
| **2.8** | Elegir herramienta de escaneo con coste (Nessus Essentials / OpenVAS / Defender for Servers) | APP-2026-007 | Decisión escrita, no instalación |
| **2.9** | Decidir si la baja de cliente se modela ahora o en DC3 | APP-2026-016 | **Ya hay código** en `release/observabilidad` (`4d5f6b2`): la decisión es mergearlo o no |

### Si algo se tiene que caer

En este orden, y nunca al revés: **2.8** (decisión documental, hallazgo moderado sin
dependencia externa), luego **2.7** (su fecha real es enero), luego **2.4**. Lo que no
se puede mover es **0.1 y 2.1**: son el alto que vence el 12-16.

## Lo que no ejecutamos nosotros

IM-2026-001 a 010. La acción aquí es una sola y es de gestión: **obtener de IT Masters
un compromiso con fecha**, incluido a qué proveedor cloud se mudarían y en qué plazo.
Sin eso, cinco moderados tienen fechas ficticias y seis hallazgos podrían desaparecer en
vez de remediarse. Conviene fijarlo por escrito antes del 2026-12-16, que es cuando
vencen sus tres altos.

---

## Criterio de cierre de esta ronda

Al 2026-12-16 deberíamos poder decir, con evidencia y sin matices:

1. Los nueve servicios externos tienen estado documentado y el diagrama de flujo existe
   → **APP-2026-001 cerrado**.
2. El POA&M cuenta 25 hallazgos y cada ficha coincide con lo medible.
3. Lo que está arreglado en git está desplegado, y `logs/releases.jsonl` lo prueba.
4. Los tres altos de infraestructura siguen abiertos, pero con **fecha comprometida por
   escrito** en vez de silencio.
