import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManifestSchema } from '@eve/shared';
import { ManagedDbProvisioner } from '../managed-db-provisioner.js';

vi.mock('@eve/shared', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    loadConfig: () => ({}),
  };
});

/**
 * Eve installs an extension PostgreSQL does not mark trusted (postgis,
 * pgvector) only into a database its project has never had. A deploy that
 * adds one to a database in use is refused here, before the tenant is
 * touched: otherwise the reconciler would fail it, and a retry would set an
 * owner password the running app does not have.
 */

const OPT_IN = 'EVE_MANAGED_DB_ALLOW_UNTRUSTED_EXTENSIONS';

const tenantUrl =
  'postgres://acme-shop-test-u-1a2b3c:ownerpw@db.internal:6543/acme-shop-test-1a2b3c?sslmode=verify-full';

const scope = {
  envId: 'env_123',
  orgId: 'org_456',
  orgSlug: 'acme',
  projectId: 'proj_123',
  projectSlug: 'shop',
  envName: 'test',
};

function buildManifest(extensions: string[]) {
  return ManifestSchema.parse({
    schema: 'eve/compose/v2',
    services: {
      db: {
        'x-eve': {
          role: 'managed_db',
          managed: { class: 'db.p1', engine: 'postgres', extensions },
        },
      },
    },
  });
}

/** A database its project has had: handed over once, credential stored. */
function inUse(overrides: Record<string, unknown> = {}) {
  return {
    id: 'mdbt_1',
    instance_id: 'mdbi_1',
    status: 'ready',
    db_name: 'acme-shop-test-1a2b3c',
    db_user: 'acme-shop-test-u-1a2b3c',
    credential_secret_ref: tenantUrl,
    ready_at: new Date('2026-12-01T09:00:00Z'),
    last_error_message: null,
    desired_extensions: [],
    enabled_extensions: [],
    desired_roles: [],
    ...overrides,
  };
}

function buildManagedDb(overrides: Record<string, unknown> = {}) {
  return {
    findTenantByEnv: vi.fn().mockResolvedValue(inUse()),
    syncTenantDesiredExtensions: vi.fn().mockResolvedValue(null),
    syncTenantDesiredRoles: vi.fn().mockResolvedValue(null),
    listTenantRoles: vi.fn().mockResolvedValue([]),
    acquireOperationLock: vi.fn().mockResolvedValue(null),
    transitionStatus: vi.fn().mockResolvedValue(null),
    syncTenantBackupConfig: vi.fn().mockResolvedValue(null),
    findInstanceById: vi.fn().mockResolvedValue({ id: 'mdbi_1', provider: 'local', region: 'local' }),
    createTenant: vi.fn(),
    ...overrides,
  };
}

function createProvisioner(managedDb: Record<string, unknown>) {
  const logger = new Logger('test');
  vi.spyOn(logger, 'log').mockImplementation(() => {});
  vi.spyOn(logger, 'warn').mockImplementation(() => {});
  return new ManagedDbProvisioner(managedDb as never, {} as never, logger);
}

function expectTenantUntouched(managedDb: ReturnType<typeof buildManagedDb>) {
  expect(managedDb.syncTenantDesiredExtensions).not.toHaveBeenCalled();
  expect(managedDb.acquireOperationLock).not.toHaveBeenCalled();
  expect(managedDb.transitionStatus).not.toHaveBeenCalled();
}

describe('a deploy that declares an extension PostgreSQL does not mark trusted', () => {
  beforeEach(() => {
    delete process.env[OPT_IN];
  });

  afterEach(() => {
    delete process.env[OPT_IN];
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('refuses a manifest with two managed_db services before making or touching any tenant', async () => {
    // Both would be named after the environment, so the second would get the first's database.
    const managedDb = buildManagedDb({ findTenantByEnv: vi.fn().mockResolvedValue(null) });
    const managed = { class: 'db.p1', engine: 'postgres' };
    const manifest = ManifestSchema.parse({
      schema: 'eve/compose/v2',
      services: {
        db: { 'x-eve': { role: 'managed_db', managed } },
        gis: { 'x-eve': { role: 'managed_db', managed: { ...managed, extensions: ['postgis'] } } },
      },
    });

    await expect(createProvisioner(managedDb).resolveManagedDbTenants({ manifest, ...scope }))
      .rejects.toThrow(/one managed database, but the manifest declares 2 managed_db services \(db, gis\)/);

    expect(managedDb.findTenantByEnv).not.toHaveBeenCalled();
    expect(managedDb.createTenant).not.toHaveBeenCalled();
    expectTenantUntouched(managedDb);
  });

  it('is refused for a database in use, naming it and saying why, before the tenant is touched', async () => {
    const managedDb = buildManagedDb();

    await expect(createProvisioner(managedDb).resolveManagedDbTenants({
      manifest: buildManifest(['postgis', 'pg_trgm']),
      ...scope,
    })).rejects.toThrow(/service "db" is already in use, so Eve will not add postgis: [\s\S]*only into a new database/);

    expectTenantUntouched(managedDb);
  });

  it('is refused for a database in use that failed, before the retry provisions it again', async () => {
    const managedDb = buildManagedDb({
      findTenantByEnv: vi.fn().mockResolvedValue(inUse({ status: 'failed', last_error_message: 'disk full' })),
    });

    await expect(createProvisioner(managedDb).resolveManagedDbTenants({
      manifest: buildManifest(['pgvector']),
      ...scope,
    })).rejects.toThrow(/will not add pgvector/);

    expectTenantUntouched(managedDb);
  });

  it('lets a database in use keep one it already has', async () => {
    const managedDb = buildManagedDb({
      findTenantByEnv: vi.fn().mockResolvedValue(inUse({
        desired_extensions: ['postgis'],
        enabled_extensions: ['postgis'],
      })),
    });

    const { managedValues } = await createProvisioner(managedDb).resolveManagedDbTenants({
      manifest: buildManifest(['postgis']),
      ...scope,
    });

    expect(managedValues.get('db.extensions')).toBe('postgis');
    expect(managedDb.transitionStatus).not.toHaveBeenCalled();
  });

  it('lets one through for a database in use when the platform opts in', async () => {
    process.env[OPT_IN] = 'true';
    vi.useFakeTimers();
    const ready = inUse({ desired_extensions: ['postgis'], enabled_extensions: ['postgis'] });
    const managedDb = buildManagedDb({
      findTenantByEnv: vi.fn()
        .mockResolvedValueOnce(inUse())
        .mockResolvedValue(ready),
      acquireOperationLock: vi.fn().mockResolvedValue(inUse()),
    });

    const pending = createProvisioner(managedDb).resolveManagedDbTenants({
      manifest: buildManifest(['postgis']),
      ...scope,
    });
    await vi.runAllTimersAsync();
    await pending;

    expect(managedDb.transitionStatus).toHaveBeenCalledWith('mdbt_1', expect.any(String), 'modifying');
  });

  it('leaves a database its project has never had to the reconciler, which installs it', async () => {
    vi.useFakeTimers();
    const fresh = inUse({ status: 'provisioning', credential_secret_ref: null, ready_at: null, desired_extensions: ['postgis'] });
    const ready = inUse({ desired_extensions: ['postgis'], enabled_extensions: ['postgis'] });
    const managedDb = buildManagedDb({
      findTenantByEnv: vi.fn()
        .mockResolvedValueOnce(fresh)
        .mockResolvedValue(ready),
    });

    const pending = createProvisioner(managedDb).resolveManagedDbTenants({
      manifest: buildManifest(['postgis']),
      ...scope,
    });
    await vi.runAllTimersAsync();
    const { managedValues } = await pending;

    expect(managedDb.syncTenantDesiredExtensions).toHaveBeenCalledWith('mdbt_1', ['postgis']);
    expect(managedValues.get('db.url')).toBe(tenantUrl);
  });

  it('also leaves a new database that failed its first provisioning to the retry', async () => {
    vi.useFakeTimers();
    const failedFresh = inUse({
      status: 'failed', credential_secret_ref: null, ready_at: null, last_error_message: 'instance busy',
    });
    const ready = inUse({ desired_extensions: ['postgis'], enabled_extensions: ['postgis'] });
    const managedDb = buildManagedDb({
      findTenantByEnv: vi.fn()
        .mockResolvedValueOnce(failedFresh)
        .mockResolvedValue(ready),
      acquireOperationLock: vi.fn().mockResolvedValue(failedFresh),
    });

    const pending = createProvisioner(managedDb).resolveManagedDbTenants({
      manifest: buildManifest(['postgis']),
      ...scope,
    });
    await vi.runAllTimersAsync();
    await pending;

    expect(managedDb.transitionStatus).toHaveBeenCalledWith('mdbt_1', expect.any(String), 'provisioning', expect.anything());
  });
});
