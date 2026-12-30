// ---------------------------------------------------------------------------
// Storage sizes
// ---------------------------------------------------------------------------
//
// `x-eve.managed.storage: 40Gi` is how much one managed database may hold.
// PostgreSQL has no quota for a database, so the reconciler measures it,
// warns at 80%, and at the size makes the database's sessions read-only by
// default. The rules are here, pure; the SQL is in `@eve/db`
// (managed-db-tenant-storage.ts).

export const BYTES_PER_GB = 1024 ** 3;

/** A whole number of Gi above 0. */
export const MANAGED_DB_STORAGE_PATTERN = /^[1-9]\d{0,4}Gi$/;

export const MANAGED_DB_STORAGE_FORMAT_ERROR =
  'Managed DB storage must be a whole number of Gi above 0, e.g. "40Gi"';

/**
 * What the platform's own Postgres server (the seeded `local` instance) has
 * to give to managed databases, in GB. Read by the orchestrator at start-up
 * and kept in the instance's `capacity_json.storage_gb`, which is where an
 * instance registered by hand states its own.
 */
export const MANAGED_DB_LOCAL_STORAGE_GB_ENV = 'EVE_MANAGED_DB_LOCAL_STORAGE_GB';

/**
 * The application name of sessions Eve opens on a tenant database with the
 * tenant's own login (`eve db`, migrations, snapshots, restores). They write
 * when the database is full, and are not ended when it fills: a restore cut
 * short would lose data.
 */
export const MANAGED_DB_EVE_SESSION = 'eve-platform';

/** `40Gi` as 40; null when there is no size, or it is not one. */
export function parseManagedDbStorage(value: string | null | undefined): number | null {
  if (!value || !MANAGED_DB_STORAGE_PATTERN.test(value)) return null;
  return Number.parseInt(value, 10);
}

/** What a server has to give, in GB; null when its operator has not said, or not so that Eve can read it. */
export function managedDbServerStorageGb(capacity: Record<string, unknown> | null | undefined): number | null {
  const value = capacity?.storage_gb;
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * What is wrong with an instance's `storage_gb`, or null. One Eve cannot read
 * would count as no limit, which is the opposite of what an operator who
 * wrote `"200"` or `0` meant.
 */
export function managedDbServerStorageProblem(capacity: Record<string, unknown> | null | undefined): string | null {
  const value = capacity?.storage_gb;
  if (value === undefined || value === null || managedDbServerStorageGb(capacity) !== null) return null;
  return `capacity_json.storage_gb must be a whole number of GB above 0, e.g. 200, and is ${JSON.stringify(value)}`;
}

/**
 * The service whose size is given in an environment's overrides (`{ services:
 * {...} }`, or the services map itself), or null. A managed database is made
 * from the manifest's own services, so a size there would be ignored.
 */
export function managedDbStorageOverride(overrides: Record<string, unknown> | null | undefined): string | null {
  const record = (value: unknown) =>
    (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});
  for (const services of [record(overrides?.services), record(overrides)]) {
    for (const [name, service] of Object.entries(services)) {
      const xEve = record(record(service)['x-eve'] ?? record(service).x_eve);
      if (record(xEve.managed).storage !== undefined) return name;
    }
  }
  return null;
}

/** Why a size in an environment's overrides is refused, and where it goes. */
export function managedDbStorageOverrideError(serviceName: string): string {
  return `storage is not read from an environment's overrides: declare it as services.${serviceName}.x-eve.managed.storage, ` +
    'where it is the size of the database in every environment';
}

/** Bytes as a person reads them, in the unit sizes are declared in. */
export function formatManagedDbStorage(bytes: number): string {
  if (Math.abs(bytes) >= BYTES_PER_GB) return `${Number((bytes / BYTES_PER_GB).toFixed(1))} Gi`;
  return `${Math.round(bytes / 1024 ** 2)} Mi`;
}

/** `ok`; `warning` from 80% of the size; `full` at it, when new writes stop. */
export type ManagedDbStorageState = 'ok' | 'warning' | 'full';

const WARNING_SHARE = 0.8;

/**
 * How far below a threshold a database must fall to leave it: 5% of the size,
 * at most half a GB. Without it, a vacuum that frees a few pages of a full
 * database would switch writes on and off, ending its sessions each time.
 */
function leavingMargin(sizeBytes: number): number {
  return Math.min(sizeBytes * 0.05, BYTES_PER_GB / 2);
}

/**
 * Where a database stands against its size. `previous` is its state when it
 * was last measured against this same size, or null when it has not been: a
 * size that was just raised is judged afresh, so writes come back at once.
 */
export function managedDbStorageState(
  usedBytes: number,
  storageGb: number | null,
  previous: ManagedDbStorageState | null,
): ManagedDbStorageState {
  if (storageGb === null) return 'ok';
  const size = storageGb * BYTES_PER_GB;
  const margin = leavingMargin(size);
  if (usedBytes >= size - (previous === 'full' ? margin : 0)) return 'full';
  if (usedBytes >= size * WARNING_SHARE - (previous === null || previous === 'ok' ? 0 : margin)) return 'warning';
  return 'ok';
}
