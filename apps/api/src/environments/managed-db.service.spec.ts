import { describe, expect, it, vi } from 'vitest';
import { ManagedDbService } from './managed-db.service';

// `eve db status` reads GET .../db/managed: the declared roles as the
// manifest gave them, and the provisioned logins (never a password). A
// schema-owner role shows the schema it owns.

function serviceWith(tenant: Record<string, unknown>, roles: Array<Record<string, unknown>>): ManagedDbService {
  const svc = new ManagedDbService((() => Promise.resolve([])) as never);
  Object.assign(svc, {
    environments: { findByProjectAndName: async () => ({ id: 'env_1' }) },
    projects: { findById: async () => ({ id: 'proj_shop', org_id: 'org_acme' }) },
    managedDb: {
      listTenantsByOrg: async () => [tenant],
      listTenantRoles: async () => roles,
    },
  });
  return svc;
}

const tenant = {
  id: 'mdbt_1',
  org_id: 'org_acme',
  project_id: 'proj_shop',
  env_id: 'env_1',
  service_name: 'db',
  instance_id: 'mdbi_1',
  db_name: 'acme-shop-staging-1a2b3c',
  class: 'db.p1',
  desired_class: null,
  status: 'provisioning',
  credential_secret_ref: 'postgres://owner:secret@db.internal:5432/acme-shop-staging-1a2b3c',
  last_error_code: null,
  last_error_message: null,
  desired_extensions: [],
  enabled_extensions: [],
  desired_roles: [
    { name: 'app', grants: 'readwrite' },
    { name: 'gotrue', grants: { schema: 'auth', owner: true } },
  ],
  storage_gb: null,
  storage_used_bytes: null,
  storage_measured_at: null,
  storage_state: 'ok',
  ready_at: null,
  created_at: new Date('2026-11-22T10:00:00Z'),
  updated_at: new Date('2026-11-22T10:00:00Z'),
};

describe('ManagedDbService status roles', () => {
  it('lists a schema-owner role with the schema it owns, and no credential', async () => {
    const svc = serviceWith(tenant, [
      {
        name: 'app', grants: 'readwrite', schema_name: null,
        db_user: 'acme-shop-staging-u-1a2b3c-app', credential_secret_ref: 'postgres://app:apppw@db.internal/x',
      },
      {
        name: 'gotrue', grants: 'owner', schema_name: 'auth',
        db_user: 'acme-shop-staging-u-1a2b3c-gotrue', credential_secret_ref: 'postgres://gotrue:gotruepw@db.internal/x',
      },
    ]);

    const status = await svc.getManagedDb('proj_shop', 'staging');

    expect(status.declared_roles).toEqual([
      { name: 'app', grants: 'readwrite' },
      { name: 'gotrue', grants: { schema: 'auth', owner: true } },
    ]);
    expect(status.roles).toEqual([
      { name: 'app', grants: 'readwrite', username: 'acme-shop-staging-u-1a2b3c-app' },
      { name: 'gotrue', grants: 'owner', schema: 'auth', username: 'acme-shop-staging-u-1a2b3c-gotrue' },
    ]);
    expect(JSON.stringify(status)).not.toMatch(/pw@/);
  });
});

describe('ManagedDbService status storage', () => {
  it('shows the declared size beside what the database holds', async () => {
    const svc = serviceWith({
      ...tenant,
      storage_gb: 40,
      // A BIGINT, as the client gives it.
      storage_used_bytes: '36507222016',
      storage_measured_at: new Date('2026-11-22T10:05:00Z'),
      storage_state: 'warning',
    }, []);

    await expect(svc.getManagedDb('proj_shop', 'staging')).resolves.toMatchObject({
      storage_gb: 40,
      storage_used_bytes: 36507222016,
      storage_measured_at: '2026-11-22T10:05:00.000Z',
      storage_state: 'warning',
    });
  });

  it('says a database is full once its writes are stopped, and not before', async () => {
    const full = { ...tenant, storage_gb: 1, storage_used_bytes: '1073741824', storage_state: 'full' };
    const state = async (changed: Date | null) =>
      (await serviceWith({ ...full, storage_writes_changed_at: changed }, []).getManagedDb('proj_shop', 'staging')).storage_state;

    expect(await state(null)).toBe('warning');
    expect(await state(new Date('2026-11-22T10:05:00Z'))).toBe('full');
  });

  it('shows no size, and nothing measured yet, for a new database that declares none', async () => {
    await expect(serviceWith(tenant, []).getManagedDb('proj_shop', 'staging')).resolves.toMatchObject({
      storage_gb: null, storage_used_bytes: null, storage_measured_at: null, storage_state: 'ok',
    });
  });
});

describe('ManagedDbService scale', () => {
  const server = { provider: 'local', host: 'db.internal', port: 5432, status: 'available', capacity_json: { max_tenants: 2 }, tenant_count: 1 };
  const p1 = { ...server, id: 'mdbi_1', instance_class: 'db.p1' };

  function scaling(instances: Array<Record<string, unknown>>) {
    const transitionStatus = vi.fn().mockResolvedValue(tenant);
    const acquireOperationLock = vi.fn().mockResolvedValue(tenant);
    const svc = serviceWith({ ...tenant, status: 'ready' }, []);
    Object.assign((svc as unknown as { managedDb: object }).managedDb, {
      findInstanceById: async () => p1,
      listActiveInstancesWithCounts: async () => instances,
      acquireOperationLock,
      transitionStatus,
    });
    return { svc, acquireOperationLock, transitionStatus };
  }

  it('asks for the class when the same server offers it', async () => {
    const { svc, transitionStatus } = scaling([p1, { ...server, id: 'mdbi_2', instance_class: 'db.p2' }]);

    await expect(svc.scaleManagedDb('proj_shop', 'staging', 'db.p2')).resolves.toMatchObject({ tenant_id: 'mdbt_1' });
    expect(transitionStatus).toHaveBeenCalledWith('mdbt_1', expect.any(String), 'modifying', { desiredClass: 'db.p2' });
  });

  it.each([
    ['no instance offers it', [p1], /no managed DB instance offers class "db.p2" \(offered: db.p1\)/],
    [
      'only another server does',
      [p1, { ...server, id: 'mdbi_2', instance_class: 'db.p2', host: 'other.internal' }],
      /offered on another server only/,
    ],
    [
      'the one that does is full',
      [p1, { ...server, id: 'mdbi_2', instance_class: 'db.p2', tenant_count: 2 }],
      /has all the databases it takes/,
    ],
  ])('refuses, changing nothing, when %s', async (_why, instances, reason) => {
    const { svc, acquireOperationLock, transitionStatus } = scaling(instances);

    await expect(svc.scaleManagedDb('proj_shop', 'staging', 'db.p2')).rejects.toThrow(reason);
    expect(acquireOperationLock).not.toHaveBeenCalled();
    expect(transitionStatus).not.toHaveBeenCalled();
  });
});

describe('ManagedDbService instances', () => {
  it('shows the operator what each server has to give, and what is taken of it', async () => {
    const at = new Date('2026-11-22T10:00:00Z');
    const row = { id: 'mdbi_1', provider: 'local', instance_class: 'db.p1', status: 'available', created_at: at, updated_at: at };
    const svc = serviceWith(tenant, []);
    Object.assign((svc as unknown as { managedDb: object }).managedDb, {
      listInstances: async () => [
        { ...row, capacity_json: { max_tenants: 50, storage_gb: 200 } },
        { ...row, id: 'mdbi_2', status: 'retired', capacity_json: null },
      ],
      listActiveInstancesWithCounts: async () => [{ id: 'mdbi_1', storage_committed_bytes: '5368709120' }],
    });

    await expect(svc.listInstances()).resolves.toMatchObject([
      { id: 'mdbi_1', storage_gb: 200, storage_committed_bytes: 5368709120 },
      { id: 'mdbi_2', storage_gb: null, storage_committed_bytes: null },
    ]);
  });
});
