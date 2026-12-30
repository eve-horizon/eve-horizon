import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { ManagedDbStorageError, managedDbQueries } from './managed-db.js';
import {
  BYTES_PER_GB,
  generateEnvironmentId,
  generateManagedDbInstanceId,
  generateManagedDbTenantId,
  generateOrgId,
  generateProjectId,
} from '@eve/shared';

// A declared size is refused when its server has no room for it, before
// anything is written. What is taken counts every database on the server,
// whichever class's row it came in by: its size, or what it holds when that
// is more or it has none.

const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

if (!testDbUrl) {
  throw new Error('TEST_DATABASE_URL or DATABASE_URL environment variable is required for tests');
}

describe('managedDbQueries storage', () => {
  let db: ReturnType<typeof postgres>;
  let managedDb: ReturnType<typeof managedDbQueries>;

  const suffix = Math.random().toString(36).slice(2, 8);
  const orgId = generateOrgId();
  const projectId = generateProjectId();
  const host = `db-${suffix}.internal`;
  let starter: string;
  let standard: string;

  async function clear() {
    await db`DELETE FROM managed_db_tenants WHERE org_id = ${orgId}`;
    await db`DELETE FROM managed_db_instances WHERE host LIKE ${`%${suffix}.internal`}`;
    await db`DELETE FROM environments WHERE project_id = ${projectId}`;
  }

  async function instance(dbClass: string, capacity: Record<string, unknown>, on = host): Promise<string> {
    const row = await managedDb.createInstance({
      id: generateManagedDbInstanceId(),
      provider: 'local',
      provider_instance_id: `${on}-${dbClass}`,
      region: 'local',
      engine_version: '16',
      host: on,
      port: 5432,
      instance_class: dbClass,
      capacity_json: capacity,
    });
    return row.id;
  }

  /** A new environment's tenant input, on the server unless told otherwise. */
  async function wanting(storageGb: number | null, instanceId = starter) {
    const envId = generateEnvironmentId();
    const name = `e${Math.random().toString(36).slice(2, 8)}`;
    await db`
      INSERT INTO environments (id, project_id, name, type, namespace)
      VALUES (${envId}, ${projectId}, ${name}, 'persistent', ${`eve-acme-${suffix}-${name}`})
    `;
    return {
      id: generateManagedDbTenantId(),
      org_id: orgId,
      project_id: projectId,
      env_id: envId,
      service_name: 'db',
      instance_id: instanceId,
      db_name: `acme-${suffix}-${name}`,
      db_user: `acme-${suffix}-${name}-u`,
      class: 'db.p1',
      storage_gb: storageGb,
    };
  }

  const tenants = async () => (await db`SELECT id FROM managed_db_tenants WHERE org_id = ${orgId}`).length;
  const holds = (id: string, gb: number) =>
    db`UPDATE managed_db_tenants SET storage_used_bytes = ${Math.round(gb * BYTES_PER_GB)} WHERE id = ${id}`;

  beforeAll(async () => {
    db = postgres(testDbUrl!, { max: 5 });
    managedDb = managedDbQueries(db);
    await db`INSERT INTO orgs (id, name, slug) VALUES (${orgId}, ${`Acme ${suffix}`}, ${`acme${suffix}`})`;
    await db`
      INSERT INTO projects (id, org_id, name, slug, repo_url, branch)
      VALUES (${projectId}, ${orgId}, ${`Shop ${suffix}`}, ${`s${suffix}`}, 'https://eve.example/shop.git', 'main')
    `;
  });

  beforeEach(async () => {
    await clear();
    starter = await instance('db.p1', { max_tenants: 50, storage_gb: 100 });
    standard = await instance('db.p2', { max_tenants: 50, storage_gb: 100 });
  });

  afterAll(async () => {
    await clear();
    await db`DELETE FROM projects WHERE id = ${projectId}`;
    await db`DELETE FROM orgs WHERE id = ${orgId}`;
    await db.end();
  });

  it('keeps a size that fits, and refuses one that does not, making no tenant and saying what is free', async () => {
    const first = await managedDb.createTenant(await wanting(60));
    expect(first).toMatchObject({ storage_gb: 60, storage_state: 'ok', storage_used_bytes: null });

    // On the row of another class, and the same server.
    const second = managedDb.createTenant(await wanting(41, standard));
    await expect(second).rejects.toBeInstanceOf(ManagedDbStorageError);
    await expect(second).rejects.toThrow(/service "db" asks for 41Gi of storage, and its server has 40 Gi free of the 100 Gi/);
    expect(await tenants()).toBe(1);

    await expect(managedDb.createTenant(await wanting(40, standard))).resolves.toMatchObject({ storage_gb: 40 });
  });

  it('counts what a database without a size holds, and what one over its size holds', async () => {
    const unsized = await managedDb.createTenant(await wanting(null));
    const over = await managedDb.createTenant(await wanting(10));
    await holds(unsized.id, 30);
    await holds(over.id, 20);

    await expect(managedDb.createTenant(await wanting(51))).rejects.toThrow(/50 Gi free of the 100 Gi/);
    await expect(managedDb.createTenant(await wanting(50))).resolves.toMatchObject({ storage_gb: 50 });
  });

  it('gives back the room of a database once it is gone, and not while it is being dropped', async () => {
    const first = await managedDb.createTenant(await wanting(100));
    await managedDb.softDeleteTenant(first.id);
    await expect(managedDb.createTenant(await wanting(1))).rejects.toThrow(/0 Mi free/);

    await managedDb.markTenantDeleted(first.id);
    await expect(managedDb.createTenant(await wanting(100))).resolves.toMatchObject({ storage_gb: 100 });
  });

  it('gives the last of the room to one of two deploys that ask at once', async () => {
    const asked = await Promise.all([wanting(60), wanting(60, standard)]);
    const settled = await Promise.allSettled(asked.map((input) => managedDb.createTenant(input)));

    expect(settled.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await tenants()).toBe(1);
  });

  it('keeps any size when the operator has not said what the server has to give', async () => {
    const silent = await instance('db.p1', { max_tenants: 50 }, `silent-${suffix}.internal`);
    await expect(managedDb.createTenant(await wanting(9000, silent))).resolves.toMatchObject({ storage_gb: 9000 });
  });

  it('raises a size within the room there is, its own part counted once', async () => {
    const mine = await managedDb.createTenant(await wanting(40));
    await managedDb.createTenant(await wanting(30));

    await expect(managedDb.syncTenantStorage(mine.id, 71)).rejects.toThrow(/asks for 71Gi.*has 70 Gi free of the 100 Gi/);
    await expect(managedDb.findTenantById(mine.id)).resolves.toMatchObject({ storage_gb: 40 });
    await expect(managedDb.syncTenantStorage(mine.id, 70)).resolves.toMatchObject({ storage_gb: 70 });
  });

  it('never refuses the size a database already has, or a smaller one it fits in', async () => {
    const mine = await managedDb.createTenant(await wanting(80));
    await db`UPDATE managed_db_instances SET capacity_json = '{"storage_gb": 50}' WHERE host = ${host}`;

    await expect(managedDb.syncTenantStorage(mine.id, 80)).resolves.toMatchObject({ storage_gb: 80 });
    await expect(managedDb.syncTenantStorage(mine.id, 60)).resolves.toMatchObject({ storage_gb: 60 });
  });

  it('refuses a first size below what the database holds, and one it already has it keeps', async () => {
    const mine = await managedDb.createTenant(await wanting(null));
    await holds(mine.id, 12.3);

    await expect(managedDb.syncTenantStorage(mine.id, 10)).rejects.toThrow(/holds 12.3 Gi, so a size of 10Gi would stop its writes/);
    await expect(managedDb.syncTenantStorage(mine.id, 13)).resolves.toMatchObject({ storage_gb: 13 });
    await holds(mine.id, 14);
    await expect(managedDb.syncTenantStorage(mine.id, 13)).resolves.toMatchObject({ storage_gb: 13 });
  });

  it('keeps the size it has when an earlier, smaller one is asked for that it has outgrown', async () => {
    const mine = await managedDb.createTenant(await wanting(40));
    await holds(mine.id, 25);

    await expect(managedDb.syncTenantStorage(mine.id, 20)).resolves.toMatchObject({ storage_gb: 40 });
    await expect(managedDb.findTenantById(mine.id)).resolves.toMatchObject({ storage_gb: 40 });
    // Once there is less in it, the next deploy lowers it.
    await holds(mine.id, 15);
    await expect(managedDb.syncTenantStorage(mine.id, 20)).resolves.toMatchObject({ storage_gb: 20 });
  });

  it('says to try again when a first size is asked for of a database nobody has measured', async () => {
    const mine = await managedDb.createTenant(await wanting(null));
    await db`UPDATE managed_db_tenants SET provider_tenant_id = 'local:x' WHERE id = ${mine.id}`;

    await expect(managedDb.syncTenantStorage(mine.id, 10)).rejects.toThrow(/has not been measured yet.*Deploy again in a minute/);
    await expect(managedDb.findTenantById(mine.id)).resolves.toMatchObject({ storage_gb: null });
    await holds(mine.id, 1);
    await expect(managedDb.syncTenantStorage(mine.id, 10)).resolves.toMatchObject({ storage_gb: 10 });
  });

  it('checks the room against the size as it is by then, when two deploys change it', async () => {
    const mine = await managedDb.createTenant(await wanting(45));
    const next = await wanting(75);
    let slow: Promise<string> = Promise.resolve('');
    // One deploy lowers the size, and another environment takes the room, while a slower deploy asks for 40.
    await db.begin(async (tx) => {
      await tx`UPDATE managed_db_tenants SET storage_gb = 20 WHERE id = ${mine.id}`;
      slow = managedDb.syncTenantStorage(mine.id, 40).then((row) => `given ${row?.storage_gb}`, (error: Error) => error.message);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await managedDbQueries(tx as never).insertTenant(next);
    });

    expect(await slow).toMatch(/asks for 40Gi.*25 Gi free of the 100 Gi/);
    await expect(managedDb.findTenantById(mine.id)).resolves.toMatchObject({ storage_gb: 20 });
  });

  it('keeps no size on the row of a database that is gone, for whichever release uses it next', async () => {
    const mine = await managedDb.createTenant(await wanting(10));
    await db`
      UPDATE managed_db_tenants
      SET storage_state = 'full', storage_measured_at = NOW(), storage_writes_changed_at = NOW() WHERE id = ${mine.id}
    `;
    await holds(mine.id, 11);
    await managedDb.softDeleteTenant(mine.id);
    await managedDb.markTenantDeleted(mine.id);

    // As an older release makes it live again: it names no column of the storage's.
    await db`UPDATE managed_db_tenants SET status = 'provisioning', deleted_at = NULL WHERE id = ${mine.id}`;
    await expect(managedDb.findTenantById(mine.id)).resolves.toMatchObject({
      storage_gb: null, storage_used_bytes: null, storage_measured_at: null, storage_state: 'ok', storage_writes_changed_at: null,
    });
  });

  it('claims a full database once, from the row as it was read', async () => {
    const mine = await managedDb.createTenant(await wanting(10));
    const claimed = await managedDb.claimTenantStorageFull(mine, 11 * BYTES_PER_GB);
    expect(claimed).toMatchObject({ storage_state: 'full', storage_writes_changed_at: null });
    await expect(managedDb.claimTenantStorageFull(mine, 11 * BYTES_PER_GB)).resolves.toBeNull();
    await expect(managedDb.recordTenantStorage(mine, { usedBytes: 1, state: 'ok', writesChangedAt: null })).resolves.toBeNull();
  });

  it('holds a row as it was read until it is let go, and not one that has moved', async () => {
    const mine = await managedDb.createTenant(await wanting(10));
    let letGo = () => {};
    expect(await managedDb.holdTenantStorage(mine, new Promise((resolve) => { letGo = resolve; }))).toBe(true);
    let taken = false;
    const taking = managedDb.syncTenantStorage(mine.id, null).then(() => { taken = true; });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(taken).toBe(false);

    letGo();
    await taking;
    expect(await managedDb.holdTenantStorage(mine, Promise.resolve())).toBe(false);
  });

  it('records a time it is given to the microsecond as the one it read', async () => {
    const mine = await managedDb.createTenant(await wanting(10));
    await db`UPDATE managed_db_tenants SET storage_state = 'full', storage_writes_changed_at = '2026-12-30 10:00:00.123456+00' WHERE id = ${mine.id}`;
    const read = await managedDb.findTenantById(mine.id);
    await expect(managedDb.recordTenantStorage(read!, { usedBytes: 1, state: 'ok', writesChangedAt: null }))
      .resolves.toMatchObject({ storage_state: 'ok' });
  });

  it('records a measurement without touching the age of an operation lock, and forgets it when the size changes', async () => {
    const mine = await managedDb.createTenant(await wanting(10));
    await db`UPDATE managed_db_tenants SET operation_token = 'held', updated_at = '2026-01-01' WHERE id = ${mine.id}`;

    const reading = { usedBytes: 9 * BYTES_PER_GB, state: 'warning' as const, writesChangedAt: null };
    const recorded = await managedDb.recordTenantStorage(mine, reading);
    expect(recorded).toMatchObject({ storage_state: 'warning', storage_used_bytes: String(9 * BYTES_PER_GB) });
    expect(recorded?.storage_measured_at).toBeInstanceOf(Date);
    expect(recorded?.updated_at).toEqual(new Date('2026-01-01'));

    // A second look that began before the first was recorded says nothing.
    await expect(managedDb.recordTenantStorage(mine, reading)).resolves.toBeNull();

    const raised = await managedDb.syncTenantStorage(mine.id, 20);
    expect(raised).toMatchObject({ storage_gb: 20, storage_measured_at: null });
    // A measurement against the old size is not one against the new.
    await expect(managedDb.recordTenantStorage(recorded!, reading)).resolves.toBeNull();
  });

  it('starts a database afresh when its row is used again after a destroy', async () => {
    const input = await wanting(10);
    const first = await managedDb.createTenant(input);
    await managedDb.recordTenantStorage(first, { usedBytes: 11 * BYTES_PER_GB, state: 'full', writesChangedAt: new Date() });
    await managedDb.softDeleteTenant(first.id);
    await managedDb.markTenantDeleted(first.id);

    await expect(managedDb.createTenant({ ...input, storage_gb: 5 })).resolves.toMatchObject({
      id: first.id, storage_gb: 5, storage_used_bytes: null, storage_measured_at: null, storage_state: 'ok',
      storage_writes_changed_at: null,
    });
  });

  it('tells placement what is taken of the server', async () => {
    const mine = await managedDb.createTenant(await wanting(25));
    await holds(mine.id, 3);
    const loads = (await managedDb.listActiveInstancesWithCounts()).filter((row) => row.host === host);

    expect(loads).toHaveLength(2);
    for (const load of loads) expect(Number(load.storage_committed_bytes)).toBe(25 * BYTES_PER_GB);
  });
});
