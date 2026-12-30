import { Logger } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, type Db } from '@eve/db';
import { ManagedDbReconcilerService } from './managed-db-reconciler.service.js';

/**
 * Eve installs a tenant's extensions as its platform login, inside the
 * tenant's own database and into "public", which the tenant can write. An
 * extension script sets its own search path (the target schema, then
 * pg_temp), so an object the tenant plants in "public" can be called by the
 * script with the platform login's rights. PostgreSQL vouches only for the
 * scripts of extensions it marks trusted. The reconciler asks the server
 * which those are, and installs the rest only into a database its project
 * has never had (no stored credential, never ready), where nothing of the
 * project's can be. A database in use gets one only when the platform opts
 * in with EVE_MANAGED_DB_ALLOW_UNTRUSTED_EXTENSIONS=true.
 *
 * The last block needs a real Postgres whose login is a superuser: set
 * TEST_DATABASE_URL. It creates and drops its own tenant database and role.
 */

const OPT_IN = 'EVE_MANAGED_DB_ALLOW_UNTRUSTED_EXTENSIONS';

// The real-Postgres block lets another untrusted extension stand in for one
// the test server does not have (by manifest name -> Postgres extname).
const standIns = vi.hoisted(() => ({ extnames: {} as Record<string, string> }));

vi.mock('@eve/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@eve/shared')>();
  return {
    ...actual,
    getSupportedExtensionDefinition: (extension: Parameters<typeof actual.getSupportedExtensionDefinition>[0]) => {
      const definition = actual.getSupportedExtensionDefinition(extension);
      const extname = standIns.extnames[extension];
      return extname ? { ...definition, extname } : definition;
    },
  };
});

type CatalogRow = { installed_version: string | null; trusted: boolean | null };

type FakeSql = ((strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>) & {
  unsafe: (text: string) => Promise<unknown[]>;
  begin: <T>(work: (tx: FakeSql) => Promise<T>) => Promise<T>;
  end: () => Promise<void>;
  statements: string[];
};

const instance = {
  id: 'mdbi_1',
  provider: 'local',
  provider_instance_id: 'local-system-postgres',
  engine_version: '16',
  host: 'db.internal',
  port: 5432,
};

const mockDb = Object.assign(() => Promise.resolve([]), { json: vi.fn(), end: vi.fn() }) as unknown as Db;

/**
 * A tenant database whose server reports `catalog` for each Postgres extname,
 * and `strangers`: what else has a hand in it (objects of another login's, a
 * session of one, settings made on the database).
 */
function createFakeSql(catalog: Record<string, CatalogRow>, strangers: string[] = []): FakeSql {
  const statements: string[] = [];
  const record = (text: string) => statements.push(text.replace(/\s+/g, ' ').trim());
  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce((acc, part, index) => acc + part + (index < values.length ? `$${index + 1}` : ''), '');
    record(text);
    if (text.includes('pg_available_extensions')) {
      const row = catalog[values[0] as string];
      return Promise.resolve(row ? [{ name: values[0], ...row }] : []);
    }
    if (text.includes('pg_db_role_setting')) return Promise.resolve(strangers.map((detail) => ({ detail })));
    if (text.includes('pg_extension')) return Promise.resolve([{ schema_name: 'public' }]);
    return Promise.resolve([]);
  }) as FakeSql;
  sql.unsafe = (text: string) => {
    record(text);
    return Promise.resolve([]);
  };
  sql.begin = (work) => work(sql);
  sql.end = vi.fn().mockResolvedValue(undefined);
  sql.statements = statements;
  return sql;
}

function buildTenant(overrides: Record<string, unknown> = {}) {
  return {
    id: 'mdbt_1',
    status: 'provisioning',
    instance_id: instance.id,
    db_name: 'acme-shop-test-1a2b3c',
    db_user: 'acme-shop-test-u-1a2b3c',
    class: 'db.p1',
    desired_class: null,
    provider_tenant_id: null,
    credential_secret_ref: null,
    ready_at: null,
    snapshot_on_delete: false,
    org_id: 'org_1',
    project_id: 'proj_1',
    env_id: 'env_1',
    backup_retention: null,
    desired_extensions: [],
    enabled_extensions: [],
    desired_roles: [],
    deleted_at: null,
    ...overrides,
  };
}

function createService(tenant: ReturnType<typeof buildTenant>, holders: unknown[] = []) {
  const service = new ManagedDbReconcilerService(mockDb);
  const managedDb = {
    forceReleaseStaleOperationLocks: vi.fn().mockResolvedValue([]),
    listTenantsNeedingReconciliation: vi.fn().mockResolvedValue([tenant]),
    findOrphanedTenants: vi.fn().mockResolvedValue([]),
    acquireOperationLock: vi.fn().mockResolvedValue(tenant),
    findInstanceById: vi.fn().mockResolvedValue(instance),
    transitionStatus: vi.fn().mockResolvedValue(tenant),
    failOperation: vi.fn().mockResolvedValue({ ...tenant, status: 'failed' }),
    markTenantExtensionsEnabled: vi.fn().mockResolvedValue(tenant),
    listTenantRoles: vi.fn().mockResolvedValue([]),
    listOtherTenantsHoldingNames: vi.fn().mockResolvedValue(holders),
  };
  Object.assign(service, { managedDb });
  return { service, managedDb };
}

const UNTRUSTED: CatalogRow = { installed_version: null, trusted: false };
const TRUSTED: CatalogRow = { installed_version: null, trusted: true };

/** A tenant whose project has had its database: it was handed over once. */
const HANDED_OVER = {
  credential_secret_ref: 'postgres://acme-shop-test-u-1a2b3c:pw@db.internal:5432/acme-shop-test-1a2b3c',
  ready_at: new Date('2026-12-01T09:00:00Z'),
};

describe('installing extensions on a tenant database', () => {
  const originalEnv = { ...process.env };
  let adminSql: FakeSql;
  let tenantSql: FakeSql;

  beforeEach(() => {
    process.env = { ...originalEnv, DATABASE_URL: 'postgres://eve:eve@localhost:5432/eve?sslmode=disable' };
    delete process.env[OPT_IN];
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  async function reconcile(
    tenant: ReturnType<typeof buildTenant>,
    catalog: Record<string, CatalogRow>,
    opts: { strangers?: string[]; holders?: unknown[] } = {},
  ) {
    adminSql = createFakeSql({});
    tenantSql = createFakeSql(catalog, opts.strangers);
    const { service, managedDb } = createService(tenant, opts.holders);
    vi.spyOn(service as any, 'connectToInstance').mockReturnValue(adminSql);
    vi.spyOn(service as any, 'connectToTenantDb').mockReturnValue(tenantSql);
    await service.reconcile();
    return managedDb;
  }

  const createExtensions = () => tenantSql.statements.filter((statement) => statement.startsWith('CREATE EXTENSION'));

  it('installs one the server does not mark trusted into a database its project has never had', async () => {
    const managedDb = await reconcile(buildTenant({ desired_extensions: ['postgis'] }), { postgis: UNTRUSTED });

    expect(createExtensions()).toEqual(['CREATE EXTENSION IF NOT EXISTS "postgis" SCHEMA "public"']);
    expect(managedDb.markTenantExtensionsEnabled).toHaveBeenCalledWith('mdbt_1', expect.any(String), ['postgis']);
    expect(managedDb.transitionStatus).toHaveBeenCalledWith('mdbt_1', expect.any(String), 'ready', expect.anything());
    expect(managedDb.failOperation).not.toHaveBeenCalled();
  });

  it('refuses one for a never-handed-over database that holds another login\'s objects or sessions', async () => {
    for (const stranger of [
      'objects owned by "acme-shop-test-u-1a2b3c"',
      'objects owned by "pg_database_owner"',
      'a session of "acme-shop-test-u-1a2b3c-app"',
      'settings made on the database',
    ]) {
      const managedDb = await reconcile(buildTenant({ desired_extensions: ['postgis'] }), { postgis: UNTRUSTED }, {
        strangers: [stranger],
      });

      expect(managedDb.failOperation).toHaveBeenCalledWith('mdbt_1', expect.any(String), {
        code: 'provider_unsupported',
        message: expect.stringContaining(`is not untouched (${stranger})`),
      });
      expect(createExtensions()).toEqual([]);
    }
  });

  it('installs into such a database only when the platform opts in', async () => {
    process.env[OPT_IN] = 'true';
    const managedDb = await reconcile(buildTenant({ desired_extensions: ['postgis'] }), { postgis: UNTRUSTED }, {
      strangers: ['objects owned by "acme-shop-test-u-1a2b3c"'],
    });

    expect(createExtensions()).toEqual(['CREATE EXTENSION IF NOT EXISTS "postgis" SCHEMA "public"']);
    expect(managedDb.failOperation).not.toHaveBeenCalled();
  });

  it('does not look for strangers when no untrusted extension needs installing', async () => {
    await reconcile(buildTenant({ desired_extensions: ['pg_trgm'] }), { pg_trgm: TRUSTED }, {
      strangers: ['objects owned by "acme-shop-test-u-1a2b3c"'],
    });

    expect(tenantSql.statements.some((statement) => statement.includes('pg_db_role_setting'))).toBe(false);
    expect(createExtensions()).toEqual(['CREATE EXTENSION IF NOT EXISTS "pg_trgm" SCHEMA "public"']);
  });

  it('refuses a tenant whose database and login another tenant holds, before touching either', async () => {
    // A second managed_db service in one environment gets the first one's names.
    const managedDb = await reconcile(
      buildTenant({ id: 'mdbt_2', desired_extensions: ['postgis'] }),
      { postgis: UNTRUSTED },
      { holders: [{ id: 'mdbt_1', service_name: 'db', status: 'ready' }] },
    );

    expect(managedDb.failOperation).toHaveBeenCalledWith('mdbt_2', expect.any(String), {
      code: 'name_in_use',
      message: expect.stringMatching(/which tenant mdbt_1 \(service "db", ready\) holds[\s\S]*one managed_db service per environment/),
    });
    expect(adminSql.statements.filter((statement) => /^(CREATE|ALTER|GRANT|REVOKE)/.test(statement))).toEqual([]);
    expect(createExtensions()).toEqual([]);
    expect(managedDb.transitionStatus).not.toHaveBeenCalledWith('mdbt_2', expect.any(String), 'ready', expect.anything());
  });

  it('refuses a declared role whose login another tenant holds, before taking it over', async () => {
    adminSql = createFakeSql({});
    tenantSql = createFakeSql({});
    const tenant = buildTenant({ desired_roles: [{ name: 'app', grants: 'readwrite' }] });
    const { service, managedDb } = createService(tenant);
    managedDb.listOtherTenantsHoldingNames.mockImplementation(async (_id: string, names: { dbName: string | null }) =>
      names.dbName === null ? [{ id: 'mdbt_9', service_name: 'db', status: 'ready' }] : []);
    vi.spyOn(service as any, 'connectToInstance').mockReturnValue(adminSql);
    vi.spyOn(service as any, 'connectToTenantDb').mockReturnValue(tenantSql);

    await service.reconcile();

    expect(managedDb.listOtherTenantsHoldingNames).toHaveBeenCalledWith('mdbt_1', {
      dbName: null,
      login: 'acme-shop-test-u-1a2b3c-app',
    });
    expect(managedDb.failOperation).toHaveBeenCalledWith('mdbt_1', expect.any(String), {
      code: 'name_in_use',
      message: expect.stringContaining('would log in as "acme-shop-test-u-1a2b3c-app", which tenant mdbt_9 already holds'),
    });
    expect(adminSql.statements.filter((statement) => statement.includes('acme-shop-test-u-1a2b3c-app'))).toEqual([]);
  });

  it('refuses one for a database its project has had, even on a retry that provisions again, and runs no install script', async () => {
    const managedDb = await reconcile(buildTenant({ ...HANDED_OVER, desired_extensions: ['postgis'] }), { postgis: UNTRUSTED });

    expect(managedDb.failOperation).toHaveBeenCalledWith('mdbt_1', expect.any(String), {
      code: 'provider_unsupported',
      message: expect.stringMatching(/only into a new database[\s\S]*EVE_MANAGED_DB_ALLOW_UNTRUSTED_EXTENSIONS=true/),
    });
    expect(createExtensions()).toEqual([]);
    expect(managedDb.markTenantExtensionsEnabled).not.toHaveBeenCalled();
  });

  it('counts either mark of a handover, and a record without them, as in use', async () => {
    for (const record of [
      { credential_secret_ref: HANDED_OVER.credential_secret_ref },
      { ready_at: HANDED_OVER.ready_at },
    ]) {
      const managedDb = await reconcile(buildTenant({ ...record, desired_extensions: ['postgis'] }), { postgis: UNTRUSTED });
      expect(managedDb.failOperation).toHaveBeenCalledWith('mdbt_1', expect.any(String), expect.objectContaining({ code: 'provider_unsupported' }));
      expect(createExtensions()).toEqual([]);
    }

    const { ready_at: _omitted, ...withoutReadyAt } = buildTenant({ desired_extensions: ['postgis'] });
    const managedDb = await reconcile(withoutReadyAt as ReturnType<typeof buildTenant>, { postgis: UNTRUSTED });
    expect(managedDb.failOperation).toHaveBeenCalledWith('mdbt_1', expect.any(String), expect.objectContaining({ code: 'provider_unsupported' }));
    expect(createExtensions()).toEqual([]);
  });

  it('goes by the server\'s flag, not the registry\'s expectation', async () => {
    const managedDb = await reconcile(buildTenant({ ...HANDED_OVER, desired_extensions: ['pg_trgm'] }), { pg_trgm: UNTRUSTED });

    expect(managedDb.failOperation).toHaveBeenCalledWith('mdbt_1', expect.any(String), expect.objectContaining({ code: 'provider_unsupported' }));
    expect(createExtensions()).toEqual([]);
  });

  it('refuses one added to a tenant that is already in use', async () => {
    const managedDb = await reconcile(buildTenant({
      ...HANDED_OVER,
      status: 'modifying',
      desired_extensions: ['pgvector', 'pg_trgm'],
      enabled_extensions: ['pg_trgm'],
    }), { vector: UNTRUSTED, pg_trgm: { installed_version: '1.6', trusted: true } });

    expect(managedDb.failOperation).toHaveBeenCalledWith('mdbt_1', expect.any(String), expect.objectContaining({ code: 'provider_unsupported' }));
    expect(createExtensions()).toEqual([]);
  });

  it('still installs the extensions the server marks trusted', async () => {
    const managedDb = await reconcile(buildTenant({ desired_extensions: ['pg_trgm', 'citext'] }), {
      pg_trgm: TRUSTED,
      citext: TRUSTED,
    });

    expect(createExtensions()).toEqual([
      'CREATE EXTENSION IF NOT EXISTS "pg_trgm" SCHEMA "public"',
      'CREATE EXTENSION IF NOT EXISTS "citext" SCHEMA "public"',
    ]);
    expect(managedDb.transitionStatus).toHaveBeenCalledWith('mdbt_1', expect.any(String), 'ready', expect.anything());
  });

  it('leaves an untrusted extension that is already installed as it is, in a database in use', async () => {
    const managedDb = await reconcile(buildTenant({ ...HANDED_OVER, desired_extensions: ['postgis'] }), {
      postgis: { installed_version: '3.4.2', trusted: false },
    });

    expect(managedDb.transitionStatus).toHaveBeenCalledWith('mdbt_1', expect.any(String), 'ready', expect.anything());
  });

  it('installs one into a database in use only when the platform opts in with exactly "true"', async () => {
    process.env[OPT_IN] = '1';
    const refused = await reconcile(buildTenant({ ...HANDED_OVER, desired_extensions: ['postgis'] }), { postgis: UNTRUSTED });
    expect(refused.failOperation).toHaveBeenCalledWith('mdbt_1', expect.any(String), expect.anything());
    expect(createExtensions()).toEqual([]);

    process.env[OPT_IN] = 'true';
    const allowed = await reconcile(buildTenant({ ...HANDED_OVER, desired_extensions: ['postgis'] }), { postgis: UNTRUSTED });
    expect(createExtensions()).toEqual(['CREATE EXTENSION IF NOT EXISTS "postgis" SCHEMA "public"']);
    expect(allowed.transitionStatus).toHaveBeenCalledWith('mdbt_1', expect.any(String), 'ready', expect.anything());
  });
});

const testDbUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!testDbUrl)('a real tenant database (real Postgres)', () => {
  const suffix = Math.random().toString(36).slice(2, 8);
  const tenant = { id: 'mdbt_ext', db_name: `eve_ext_${suffix}`, db_user: `eve_ext_${suffix}_owner` };
  const originalEnv = { ...process.env };
  let target: typeof instance;
  let server: Db;
  let tenantSide: Db;

  function installTenantExtensions(extensions: string[], opts: { newDatabase: boolean }): Promise<void> {
    const service = new ManagedDbReconcilerService(mockDb) as unknown as {
      installTenantExtensions: (
        target: typeof instance,
        tenant: object,
        extensions: string[],
        opts: { newDatabase: boolean },
      ) => Promise<void>;
    };
    return service.installTenantExtensions(target, tenant, extensions, opts);
  }

  async function installed(): Promise<Array<{ extname: string; schema: string }>> {
    return tenantSide<{ extname: string; schema: string }[]>`
      SELECT e.extname::text AS extname, n.nspname::text AS schema
      FROM pg_catalog.pg_extension e
      JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
      WHERE e.extname <> 'plpgsql'
      ORDER BY 1
    `;
  }

  beforeAll(async () => {
    const url = new URL(testDbUrl!);
    target = { ...instance, provider_instance_id: 'local-test', host: url.hostname, port: Number(url.port || 5432) };
    process.env.DATABASE_URL = testDbUrl;
    // PostGIS and pgvector may not be on the test server; dblink and
    // postgres_fdw, which PostgreSQL does not mark trusted either, stand in.
    standIns.extnames.postgis = 'dblink';
    standIns.extnames.pgvector = 'postgres_fdw';
    server = createDb(testDbUrl!);
    await server.unsafe(`CREATE ROLE "${tenant.db_user}" LOGIN`);
    await server.unsafe(`CREATE DATABASE "${tenant.db_name}" OWNER "${tenant.db_user}"`);
    url.pathname = `/${tenant.db_name}`;
    tenantSide = createDb(url.toString());
  });

  afterEach(() => {
    delete process.env[OPT_IN];
  });

  afterAll(async () => {
    process.env = { ...originalEnv };
    delete standIns.extnames.postgis;
    delete standIns.extnames.pgvector;
    await tenantSide?.end({ timeout: 1 });
    if (!server) return;
    await server`
      SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE datname = ${tenant.db_name}
    `;
    await server.unsafe(`DROP DATABASE IF EXISTS "${tenant.db_name}"`);
    await server.unsafe(`DROP ROLE IF EXISTS "${tenant.db_user}"`);
    await server.end({ timeout: 1 });
  });

  it('installs pg_trgm, which the server marks trusted, into a database in use', async () => {
    await installTenantExtensions(['pg_trgm'], { newDatabase: false });

    expect(await installed()).toEqual([{ extname: 'pg_trgm', schema: 'public' }]);
  });

  it('refuses an extension the server does not mark trusted for a database in use, and installs nothing', async () => {
    await expect(installTenantExtensions(['postgis'], { newDatabase: false })).rejects.toMatchObject({
      code: 'provider_unsupported',
      message: expect.stringContaining(`${OPT_IN}=true`),
    });

    expect(await installed()).toEqual([{ extname: 'pg_trgm', schema: 'public' }]);
  });

  it('refuses it for a never-handed-over database holding an object of the tenant login\'s', async () => {
    // As if the database were another tenant's, or its template carried a plant.
    await tenantSide.unsafe(`CREATE FUNCTION public.planted() RETURNS int LANGUAGE sql AS 'SELECT 1'`);
    await tenantSide.unsafe(`ALTER FUNCTION public.planted() OWNER TO "${tenant.db_user}"`);
    try {
      await expect(installTenantExtensions(['postgis'], { newDatabase: true })).rejects.toMatchObject({
        code: 'provider_unsupported',
        message: expect.stringContaining(`is not untouched (objects owned by "${tenant.db_user}")`),
      });
      expect(await installed()).toEqual([{ extname: 'pg_trgm', schema: 'public' }]);
    } finally {
      await tenantSide.unsafe('DROP FUNCTION public.planted()');
    }
  });

  it('refuses it while the tenant login has a session in the database', async () => {
    const password = Math.random().toString(36).slice(2);
    await server.unsafe(`ALTER ROLE "${tenant.db_user}" PASSWORD '${password}'`);
    const url = new URL(testDbUrl!);
    url.username = tenant.db_user;
    url.password = password;
    url.pathname = `/${tenant.db_name}`;
    const owner = createDb(url.toString());
    try {
      await owner`SELECT 1`;
      await expect(installTenantExtensions(['postgis'], { newDatabase: true })).rejects.toMatchObject({
        code: 'provider_unsupported',
        message: expect.stringContaining(`a session of "${tenant.db_user}"`),
      });
      expect(await installed()).toEqual([{ extname: 'pg_trgm', schema: 'public' }]);
    } finally {
      await owner.end({ timeout: 1 });
      await server.unsafe(`ALTER ROLE "${tenant.db_user}" PASSWORD NULL`);
    }
  });

  it('refuses it for an object given to pg_database_owner, which leaves no pg_shdepend row', async () => {
    await tenantSide.unsafe(`CREATE FUNCTION public.hidden() RETURNS int LANGUAGE sql AS 'SELECT 1'`);
    await tenantSide.unsafe('ALTER FUNCTION public.hidden() OWNER TO pg_database_owner');
    try {
      await expect(installTenantExtensions(['postgis'], { newDatabase: true })).rejects.toMatchObject({
        code: 'provider_unsupported',
        message: expect.stringContaining('is not untouched (objects owned by "pg_database_owner")'),
      });
      expect(await installed()).toEqual([{ extname: 'pg_trgm', schema: 'public' }]);
    } finally {
      await tenantSide.unsafe('DROP FUNCTION public.hidden()');
    }
  });

  it('refuses it for a database with settings made on it', async () => {
    await server.unsafe(`ALTER DATABASE "${tenant.db_name}" SET work_mem = '8MB'`);
    try {
      await expect(installTenantExtensions(['postgis'], { newDatabase: true })).rejects.toMatchObject({
        code: 'provider_unsupported',
        message: expect.stringContaining('is not untouched (settings made on the database)'),
      });
    } finally {
      await server.unsafe(`ALTER DATABASE "${tenant.db_name}" RESET ALL`);
    }
  });

  it('installs it into "public" in a database its project has never had', async () => {
    await installTenantExtensions(['postgis'], { newDatabase: true });

    expect(await installed()).toEqual([
      { extname: 'dblink', schema: 'public' },
      { extname: 'pg_trgm', schema: 'public' },
    ]);
  });

  it('installs one into a database in use when the platform opts in', async () => {
    process.env[OPT_IN] = 'true';

    await installTenantExtensions(['pgvector'], { newDatabase: false });

    expect(await installed()).toEqual([
      { extname: 'dblink', schema: 'public' },
      { extname: 'pg_trgm', schema: 'public' },
      { extname: 'postgres_fdw', schema: 'public' },
    ]);
  });
});
