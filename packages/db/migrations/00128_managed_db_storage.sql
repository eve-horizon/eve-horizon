-- 00128_managed_db_storage.sql
-- A size for a managed database (manifest `x-eve.managed.storage`), and what
-- the reconciler last measured. A tenant without a size is measured too, so
-- `eve db status` and the room left on its server are true, but nothing is
-- held to anything: storage_state stays 'ok'.
--
-- At its size a database is made read-only by default (ALTER DATABASE ... SET
-- default_transaction_read_only = on), and storage_state is 'full'.
-- storage_writes_changed_at is the server's time of the last such change:
-- sessions older than it still follow the setting before. The row says 'full'
-- before the setting is made; until it is, there is no such time.
--
-- Rollback: the previous release reads none of these columns and lifts
-- nothing, so a database that is full would stay read-only by default. Before
-- rolling back, set storage_gb and storage_measured_at to NULL in every row,
-- and wait until the reconciler has left none 'full' (docs/system/db.md,
-- "Storage size").

-- Do not queue behind a long transaction holding the table.
SET LOCAL lock_timeout = '5s';

ALTER TABLE managed_db_tenants
  ADD COLUMN IF NOT EXISTS storage_gb INTEGER
    CONSTRAINT managed_db_tenants_storage_gb_positive CHECK (storage_gb > 0),
  ADD COLUMN IF NOT EXISTS storage_used_bytes BIGINT,
  -- NULL: not measured yet against the present size.
  ADD COLUMN IF NOT EXISTS storage_measured_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS storage_state TEXT NOT NULL DEFAULT 'ok'
    CONSTRAINT managed_db_tenants_storage_state_known CHECK (storage_state IN ('ok', 'warning', 'full')),
  ADD COLUMN IF NOT EXISTS storage_writes_changed_at TIMESTAMPTZ;
