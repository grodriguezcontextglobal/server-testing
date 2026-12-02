-- Indice faltante en item_inv_assigned_event (medicion de produccion 2026-12-02).
-- Mismo patron idempotente que add_performance_indexes.sql: consulta
-- INFORMATION_SCHEMA.STATISTICS antes de crear, asi que es seguro re-ejecutarlo.
--
-- Estado medido en produccion:
--   75.015 filas, 164 event_id distintos, 39.583 item_id distintos.
--   Unico indice existente: PRIMARY (item_id, event_id)  <- item_id va PRIMERO.
--
-- Por que hace falta:
--   La PK solo sirve cuando la consulta fija item_id. Las consultas que filtran
--   unicamente por evento no pueden usarla (event_id es la segunda columna) y
--   recorren la tabla entera:
--     DELETE FROM item_inv_assigned_event WHERE event_id = ?
--     DELETE FROM item_inv_assigned_event WHERE event_id = ? AND item_id IN (?, ?)
--     ... JOIN item_inv_assigned_event iae ON ei.event_id = iae.event_id
--   Con 164 eventos, el indice reduce ese recorrido de ~75.015 filas a ~460 de media.
--
-- Ya cubiertos por la PK, no se tocan:
--   WHERE event_id = ? AND item_id = ?      (ambas en igualdad)
--   JOIN ... ON iiae.item_id = ii.item_id   (prefijo de la PK)
--
-- Se declara (event_id, item_id) y no solo (event_id): en InnoDB el indice
-- secundario lleva la PK anexada igualmente, asi que ocupa lo mismo, pero
-- declararlo explicito deja claro que las busquedas por evento son cubiertas.

SET @dbname = DATABASE();
SET @tablename = "item_inv_assigned_event";
SET @indexname = "idx_item_inv_assigned_event_event_id";
SET @preparedStatementIndex = (SELECT IF(
  (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
    WHERE (table_name = @tablename) AND (table_schema = @dbname) AND (index_name = @indexname)
  ) > 0,
  "SELECT 1",
  "CREATE INDEX idx_item_inv_assigned_event_event_id ON item_inv_assigned_event(event_id, item_id)"
));
PREPARE createIndexIfNotExists FROM @preparedStatementIndex;
EXECUTE createIndexIfNotExists;
DEALLOCATE PREPARE createIndexIfNotExists;
