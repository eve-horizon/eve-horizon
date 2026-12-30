import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BYTES_PER_GB, ManifestSchema } from '@eve/shared';
import { ManagedDbProvisioner } from '../managed-db-provisioner.js';

vi.mock('@eve/shared', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return { ...actual, loadConfig: () => ({}) };
});

/**
 * A deploy keeps the size the manifest declares, before it touches anything
 * else of the tenant, and gives it to the app. One that cannot be given stops
 * the deploy there. (The rules themselves are tested on a real database, in
 * packages/db/src/queries/managed-db-storage.test.ts.)
 */

const scope = {
  envId: 'env_123',
  orgId: 'org_456',
  orgSlug: 'acme',
  projectId: 'proj_123',
  projectSlug: 'shop',
  envName: 'test',
};

const manifest = (storage?: string) => ManifestSchema.parse({
  schema: 'eve/compose/v2',
  services: {
    db: { 'x-eve': { role: 'managed_db', managed: { class: 'db.p1', ...(storage ? { storage } : {}) } } },
  },
});

function tenant(overrides: Record<string, unknown> = {}) {
  return {
    id: 'mdbt_1',
    instance_id: 'mdbi_1',
    status: 'ready',
    credential_secret_ref: 'postgres://u:pw@db.internal:5432/acme-shop-test',
    ready_at: new Date('2026-12-01T09:00:00Z'),
    desired_extensions: [],
    enabled_extensions: [],
    desired_roles: [],
    storage_gb: null as number | null,
    storage_state: 'ok',
    storage_used_bytes: null as string | null,
    provider_tenant_id: 'local:acme-shop-test' as string | null,
    ...overrides,
  };
}

function setUp(existing: ReturnType<typeof tenant> | null, overrides: Record<string, unknown> = {}) {
  let row = existing;
  const managedDb = {
    findTenantByEnv: vi.fn(async () => row),
    listOtherTenantsHoldingNames: vi.fn(async (): Promise<unknown[]> => []),
    createTenant: vi.fn(async (input: Record<string, unknown>) => (row = tenant(input))),
    syncTenantStorage: vi.fn(async (_id: string, storageGb: number | null) => (row = { ...row!, storage_gb: storageGb })),
    syncTenantDesiredExtensions: vi.fn(async () => row),
    syncTenantDesiredRoles: vi.fn(async () => row),
    listTenantRoles: vi.fn(async () => []),
    acquireOperationLock: vi.fn(async () => row),
    transitionStatus: vi.fn(async () => row),
    syncTenantBackupConfig: vi.fn(async () => row),
    findInstanceById: vi.fn(async () => ({ id: 'mdbi_1', provider: 'local', region: 'local' })),
    listActiveInstancesWithCounts: vi.fn(async () => [{
      id: 'mdbi_1',
      status: 'available',
      instance_class: 'db.p1',
      capacity_json: { max_tenants: 50, storage_gb: 100 },
      tenant_count: 1,
      storage_committed_bytes: String(70 * BYTES_PER_GB),
    }]),
    ...overrides,
  };
  const logger = new Logger('test');
  vi.spyOn(logger, 'log').mockImplementation(() => {});
  vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const provisioner = new ManagedDbProvisioner(managedDb as never, {} as never, logger);
  return { managedDb, deploy: (storage?: string) => provisioner.resolveManagedDbTenants({ manifest: manifest(storage), ...scope }) };
}

describe('a deploy that declares a storage size', () => {
  afterEach(() => vi.useRealTimers());

  it('makes the database with its size, and gives the app the number', async () => {
    const { managedDb, deploy } = setUp(null);

    const { managedValues } = await deploy('30Gi');

    expect(managedDb.createTenant).toHaveBeenCalledWith(expect.objectContaining({ storage_gb: 30 }));
    expect(managedValues.get('db.storage_gb')).toBe('30');
  });

  it('refuses a new database its server has no room for, saying what is free, and makes none', async () => {
    const { managedDb, deploy } = setUp(null);

    await expect(deploy('31Gi')).rejects.toThrow(
      /service "db" asks for 31Gi of storage, and its server has 30 Gi free of the 100 Gi it has to give. Nothing was changed/,
    );
    expect(managedDb.createTenant).not.toHaveBeenCalled();
  });

  it('still says there is no instance of the class when that is what is missing', async () => {
    const { deploy } = setUp(null, { listActiveInstancesWithCounts: vi.fn(async () => []) });

    await expect(deploy('1Gi')).rejects.toThrow(/No available managed DB instance for class "db.p1"/);
  });

  it('stops before anything else of the tenant is touched when a new size is refused', async () => {
    const refused = vi.fn(async () => { throw new Error('asks for 90Gi'); });
    // A failed tenant too: its retry would set a new owner password.
    const { managedDb, deploy } = setUp(tenant({ status: 'failed', storage_gb: 40 }), { syncTenantStorage: refused });

    await expect(deploy('90Gi')).rejects.toThrow('asks for 90Gi');
    expect(managedDb.acquireOperationLock).not.toHaveBeenCalled();
    expect(managedDb.syncTenantDesiredExtensions).not.toHaveBeenCalled();
    expect(managedDb.syncTenantDesiredRoles).not.toHaveBeenCalled();
  });

  it('goes on with the size it has when the manifest goes back to one it has outgrown, and says so', async () => {
    const outgrown = tenant({ storage_gb: 40, storage_used_bytes: String(25 * BYTES_PER_GB), storage_state: 'full' });
    const { managedDb, deploy } = setUp(outgrown, { syncTenantStorage: vi.fn(async () => outgrown) });

    const { managedValues, warnings } = await deploy('20Gi');

    expect(warnings).toEqual([expect.stringMatching(/"db" holds 25 Gi, so its size stays at 40Gi and not the 20Gi the manifest declares/)]);
    // The app is told what it is held to, and there is nothing to wait for.
    expect(managedValues.get('db.storage_gb')).toBe('40');
    expect(managedDb.transitionStatus).not.toHaveBeenCalled();
  });

  it('has nothing to say when the size is as declared', async () => {
    expect((await setUp(tenant({ storage_gb: 40 })).deploy('40Gi')).warnings).toEqual([]);
    expect((await setUp(tenant({ storage_gb: 40 })).deploy('50Gi')).warnings).toEqual([]);
  });

  describe('when another service of the environment holds its database', () => {
    const holder = { id: 'mdbt_9', env_id: scope.envId, service_name: 'postgres', status: 'ready', deleted_at: null };

    it('refuses a renamed service before a row is made, naming the one there is', async () => {
      const { managedDb, deploy } = setUp(null, { listOtherTenantsHoldingNames: vi.fn(async () => [holder]) });

      await expect(deploy('10Gi')).rejects.toThrow(/environment has one already, as service "postgres".*Name the service "postgres"/);
      expect(managedDb.createTenant).not.toHaveBeenCalled();
    });

    it('gives no size to the row an earlier rename left', async () => {
      const { managedDb, deploy } = setUp(
        tenant({ status: 'failed', provider_tenant_id: null }),
        { listOtherTenantsHoldingNames: vi.fn(async () => [holder]) },
      );

      await expect(deploy('10Gi')).rejects.toThrow(/as service "postgres"/);
      expect(managedDb.syncTenantStorage).not.toHaveBeenCalled();
      expect(managedDb.acquireOperationLock).not.toHaveBeenCalled();
    });

    it('says to wait while that one is being deleted, and names no one of another environment', async () => {
      const deleting = setUp(null, { listOtherTenantsHoldingNames: vi.fn(async () => [{ ...holder, deleted_at: new Date() }]) });
      await expect(deleting.deploy()).rejects.toThrow(/still being deleted.*Deploy again once it is gone/);

      const elsewhere = setUp(null, { listOtherTenantsHoldingNames: vi.fn(async () => [{ ...holder, env_id: 'env_other' }]) });
      await expect(elsewhere.deploy()).rejects.toThrow(/its database's name is taken/);
      await expect(elsewhere.deploy()).rejects.not.toThrow(/postgres/);
    });

    it('asks nothing of a database that is there', async () => {
      const { managedDb, deploy } = setUp(tenant());
      await deploy();
      expect(managedDb.listOtherTenantsHoldingNames).not.toHaveBeenCalled();
    });
  });

  it('leaves a size that has not changed alone, and a database that declares none', async () => {
    const sized = setUp(tenant({ storage_gb: 40 }));
    await sized.deploy('40Gi');
    expect(sized.managedDb.syncTenantStorage).not.toHaveBeenCalled();

    const unsized = setUp(tenant());
    const { managedValues } = await unsized.deploy();
    expect(unsized.managedDb.syncTenantStorage).not.toHaveBeenCalled();
    expect(unsized.managedDb.transitionStatus).not.toHaveBeenCalled();
    // Empty, and not the placeholder's own text.
    expect(managedValues.get('db.storage_gb')).toBe('');
  });

  it('takes the size off when the manifest no longer has one', async () => {
    const { managedDb, deploy } = setUp(tenant({ storage_gb: 40 }));
    await deploy();
    expect(managedDb.syncTenantStorage).toHaveBeenCalledWith('mdbt_1', null);
    expect(managedDb.transitionStatus).not.toHaveBeenCalled();
  });

  it('waits for writes to come back when the size of a full database is raised', async () => {
    const { managedDb, deploy } = setUp(tenant({ storage_gb: 40, storage_state: 'full' }));

    await deploy('50Gi');

    expect(managedDb.syncTenantStorage).toHaveBeenCalledWith('mdbt_1', 50);
    expect(managedDb.transitionStatus).toHaveBeenCalledWith('mdbt_1', expect.any(String), 'modifying');
  });
});
