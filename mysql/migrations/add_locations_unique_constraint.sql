-- UNIQUE(company_id, location_name) en locations.
-- Mismo patron idempotente que add_performance_indexes.sql: consulta
-- INFORMATION_SCHEMA.STATISTICS antes de crear, asi que es seguro re-ejecutarlo.
--
-- Contexto: en prod (2026-10-16) `locations` tenia 255 filas para 128 locaciones
-- reales. La deduplicacion (mysql/scripts/merge-duplicate-locations.js, c1f65cc)
-- las fusiono, pero sin esta restriccion nada impide que vuelvan a aparecer.
--
-- Estado verificado en produccion antes de aplicar (2026-12-02):
--   130 filas
--   0 duplicados exactos de (company_id, location_name)
--   0 duplicados ignorando mayusculas/minusculas y espacios
--   0 filas con company_id NULL, location_name NULL o vacio
--   collation de location_name: utf8mb4_0900_ai_ci
--
-- Sobre el collation: `_ai_ci` ignora acentos y mayusculas, de modo que la
-- restriccion tratara "Warehouse", "warehouse" y "Wárehouse" como la MISMA
-- locacion y rechazara la segunda con error 1062. Es justo lo que se quiere:
-- la duplicacion original venia en buena parte de variantes de escritura.
--
-- Nota: idx_company_id queda redundante, porque company_id es el prefijo de
-- esta restriccion. No se elimina aqui para no mezclar un DROP en una migracion
-- que solo anade; es una limpieza aparte.

SET @dbname = DATABASE();
SET @tablename = "locations";
SET @indexname = "uq_locations_company_name";
SET @preparedStatementIndex = (SELECT IF(
  (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
    WHERE (table_name = @tablename) AND (table_schema = @dbname) AND (index_name = @indexname)
  ) > 0,
  "SELECT 1",
  "CREATE UNIQUE INDEX uq_locations_company_name ON locations(company_id, location_name)"
));
PREPARE createIndexIfNotExists FROM @preparedStatementIndex;
EXECUTE createIndexIfNotExists;
DEALLOCATE PREPARE createIndexIfNotExists;
