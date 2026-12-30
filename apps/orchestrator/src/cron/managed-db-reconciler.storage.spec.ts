import { Logger } from '@nestjs/common';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, managedDbQueries, type Db, type ManagedDbTenant } from '@eve/db';
import {
  executeRestore,
  executeSnapshot,
  generateEnvironmentId,
  generateManagedDbInstanceId,
  generateManagedDbTenantId,
  generateOrgId,
  generateProjectId,
  type SnapshotUploadTarget,
} from '@eve/shared';
import { ManagedDbReconcilerService } from './managed-db-reconciler.service.js';

/**
 * A database held to its size, on a real server. Eve's platform login is not
 * a superuser here (as on Cloud SQL). The database is filled to a real 1 Gi,
 * the smallest size there is, by an app that keeps a connection pool.
 *
 * Needs a Postgres whose login is a superuser, on a database that has Eve's
 * migrations: set TEST_DATABASE_URL. The spec makes and drops its own rows,
 * roles and tenant database. It also needs psql, and pg_dump of the server's
 * version or newer.
 */

const testDbUrl = process.env.TEST_DATABASE_URL;
const READ_ONLY = '25006';
const MIB = 1024 ** 2;

describe.skipIf(!testDbUrl)('a managed database held to its storage size (real Postgres)', () => {
  const suffix = Math.random().toString(36).slice(2, 8);
  const platform = `eve_storage_${suffix}`;
  const owner = `acme-shop-${suffix}-u`;
  const dbName = `acme-shop-${suffix}`;
  const orgId = generateOrgId();
  const projectId = generateProjectId();
  const envId = generateEnvironmentId();
  const instanceId = generateManagedDbInstanceId();
  const largerInstanceId = generateManagedDbInstanceId();
  const tenantId = generateManagedDbTenantId();
  const { hostname, port } = new URL(testDbUrl ?? 'postgres://localhost:5432');

  const originalUrl = process.env.DATABASE_URL;
  const files = mkdtempSync(join(tmpdir(), 'eve-storage-'));
  let db: Db;
  let managedDb: ReturnType<typeof managedDbQueries>;
  let service: ManagedDbReconcilerService;
  /** The app's pool, on its declared role; it is never told of anything. */
  let app: Db;
  const open: Db[] = [];

  async function tenant(): Promise<ManagedDbTenant> {
    const [row] = await db<ManagedDbTenant[]>`SELECT * FROM managed_db_tenants WHERE id = ${tenantId}`;
    return row;
  }

  /** An orchestrator that sees only this spec's rows, on a server other specs may share. */
  function orchestrator(evesDb = db): ManagedDbReconcilerService {
    const made = new ManagedDbReconcilerService(evesDb);
    const own = queriesOf(made);
    own.listInstances = async () => (await managedDb.listInstances()).filter((i) => [instanceId, largerInstanceId].includes(i.id));
    own.listTenantsNeedingReconciliation = async () =>
      (await managedDb.listTenantsNeedingReconciliation()).filter((t) => t.id === tenantId);
    own.findOrphanedTenants = async () => [];
    return made;
  }

  const queriesOf = (made: ManagedDbReconcilerService) =>
    (made as unknown as { managedDb: ReturnType<typeof managedDbQueries> }).managedDb;

  /** The size changed as a deploy leaves it: not measured against yet. */
  const sizeIs = (gb: number | null) =>
    db`UPDATE managed_db_tenants SET storage_gb = ${gb}, storage_measured_at = NULL WHERE id = ${tenantId}`;

  /** Whether the server makes the database's new sessions read-only. */
  async function setReadOnly(): Promise<boolean> {
    const rows = await db`
      SELECT 1 FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase
      WHERE d.datname = ${dbName} AND s.setrole = 0 AND 'default_transaction_read_only=on' = ANY (s.setconfig)
    `;
    return rows.length > 0;
  }

  /** What was told of the database since `from` events had been. */
  const toldSince = async (from: number) => (await events()).slice(from).map((event) => event.type.split('.').at(-1));

  /** The owner changes its database and does not commit; resolves, when it has, to what commits it. */
  async function leaveOpen(change: string): Promise<() => Promise<void>> {
    const sql = await connect('owner', 'eve-platform');
    let commit = () => {};
    let work: Promise<unknown> = Promise.resolve();
    await new Promise<void>((begun) => {
      work = sql.begin('read write', async (tx) => {
        await tx.unsafe(`ALTER DATABASE "${dbName}" ${change}`);
        begun();
        await new Promise<void>((resolve) => { commit = resolve; });
      });
    });
    return async () => {
      commit();
      await work;
    };
  }

  /** Whether `work` is done within `ms`; it goes on either way. */
  const doneWithin = (ms: number, work: Promise<unknown>) =>
    Promise.race([work.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), ms))]);

  /** Measured now: the state in the row afterwards, once the app's client has noticed any session that was ended. */
  async function look(): Promise<string> {
    await service.holdStorage();
    await noticed();
    return (await tenant()).storage_state;
  }

  /** A session told to end goes when the server gets to it, which on a busy disk takes a moment. */
  async function noticed(): Promise<void> {
    for (let i = 0; i < 10; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const older = await db`
        SELECT 1 FROM pg_stat_activity a JOIN managed_db_tenants t ON t.db_name = a.datname
        WHERE t.id = ${tenantId} AND a.usename LIKE ${`${owner}%`} AND a.backend_start < t.storage_writes_changed_at
      `;
      if (older.length === 0) return;
    }
  }

  /** A client as an app makes one. Used one statement at a time, it keeps to one session. */
  async function connect(login: 'owner' | 'app', sessionName = 'app'): Promise<Db> {
    const url = new URL(login === 'owner'
      ? (await tenant()).credential_secret_ref!
      : (await managedDb.listTenantRoles(tenantId))[0].credential_secret_ref!);
    url.searchParams.set('application_name', sessionName);
    const client = createDb(url.toString());
    open.push(client);
    return client;
  }

  /** A script as the owner, through psql; resolves to its exit code. */
  async function runPsql(sessionName: string, script: string): Promise<number> {
    const { username, password } = await dbConfig();
    const child = spawn('psql', [
      `--host=${hostname}`, `--port=${port || '5432'}`, `--username=${username}`, '--no-password',
      '--quiet', '--set=ON_ERROR_STOP=1', dbName,
    ], { env: { ...process.env, PGPASSWORD: password, PGAPPNAME: sessionName }, stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.on('error', () => {});
    child.stdin.end(script);
    return new Promise((resolve) => child.on('exit', (code) => resolve(code ?? -1)));
  }

  /** The SQLSTATE a statement fails with, or null when it works. */
  async function outcome(work: PromiseLike<unknown>): Promise<string | null> {
    try {
      await work;
      return null;
    } catch (error) {
      return (error as { code?: string }).code ?? String(error);
    }
  }

  /**
   * The pool writes again. A statement sent in the moment its session ends is
   * lost with it, as on any restart of the server, and the next goes to a new
   * session. What may never be seen again is a refusal: that would be a
   * session that still follows the old setting.
   */
  async function writesAgain(client: Db, body: string): Promise<void> {
    const seen: Array<string | null> = [];
    while (seen.slice(-6).filter((code) => code === null).length < 6 && seen.length < 20) {
      seen.push(await outcome(client`INSERT INTO notes (body) VALUES (${body})`));
    }
    expect(seen.slice(-6)).toEqual(Array(6).fill(null));
    expect(seen.filter((code) => code !== null && code !== '57P01' && code !== 'CONNECTION_CLOSED')).toEqual([]);
  }

  /** Every connection of the pool in use at once, so each has begun a session. */
  const wakePool = () => Promise.all([1, 2, 3].map(() => app`SELECT pg_sleep(0.05)`));

  async function fillTo(mib: number): Promise<void> {
    const sql = await connect('owner');
    for (;;) {
      const [{ used }] = await sql<{ used: string }[]>`SELECT pg_database_size(current_database()) AS used`;
      const missing = mib * MIB - Number(used);
      if (missing <= 0) break;
      // Four rows to a page of 8 KB, too short to be compressed or moved out.
      const rows = Math.ceil(missing / 2048) + 64;
      await sql.unsafe(`INSERT INTO filler SELECT repeat('x', 1900) FROM generate_series(1, ${rows})`);
    }
    await sql.end();
  }

  async function events(): Promise<Array<{ type: string; env_name: string | null; payload_json: Record<string, unknown> }>> {
    return db`SELECT type, env_name, payload_json FROM events WHERE project_id = ${projectId} ORDER BY created_at, id`;
  }

  async function dbConfig() {
    const url = new URL((await tenant()).credential_secret_ref!);
    return {
      host: url.hostname,
      port: Number(url.port),
      username: decodeURIComponent(url.username),
      password: url.password,
      database: url.pathname.slice(1),
    };
  }

  /** A snapshot store that is one file. */
  const store = {
    bucket: 'snapshots',
    key: 'one',
    client: {
      async uploadStream(_bucket: string, _key: string, body: Readable) {
        await pipeline(body, createWriteStream(join(files, 'one')));
        return statSync(join(files, 'one')).size;
      },
      async getObjectStream() {
        return createReadStream(join(files, 'one'));
      },
    },
  } as unknown as SnapshotUploadTarget;

  beforeAll(async () => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const adminUrl = new URL(testDbUrl!);
    adminUrl.searchParams.set('client_min_messages', 'warning');
    db = createDb(adminUrl.toString());
    managedDb = managedDbQueries(db);
    await db.unsafe(`CREATE ROLE ${platform} LOGIN CREATEDB CREATEROLE PASSWORD 'pw'`);
    const platformUrl = new URL(testDbUrl!);
    platformUrl.username = platform;
    platformUrl.password = 'pw';
    process.env.DATABASE_URL = platformUrl.toString();

    await db`INSERT INTO orgs (id, name, slug) VALUES (${orgId}, ${`Acme ${suffix}`}, ${`acme${suffix}`})`;
    await db`
      INSERT INTO projects (id, org_id, name, slug, repo_url, branch)
      VALUES (${projectId}, ${orgId}, ${`Shop ${suffix}`}, ${`s${suffix}`}, 'https://eve.example/shop.git', 'main')
    `;
    await db`
      INSERT INTO environments (id, project_id, name, type, namespace)
      VALUES (${envId}, ${projectId}, 'test', 'persistent', ${`eve-acme-${suffix}-test`})
    `;
    for (const [id, dbClass] of [[instanceId, 'db.p1'], [largerInstanceId, 'db.p2']]) {
      await managedDb.createInstance({
        id,
        provider: 'local',
        provider_instance_id: `spec-${suffix}-${dbClass}`,
        region: 'local',
        engine_version: '16',
        host: hostname,
        port: Number(port || 5432),
        instance_class: dbClass,
        capacity_json: { max_tenants: 50, storage_gb: 4 },
      });
    }
    await managedDb.createTenant({
      id: tenantId,
      org_id: orgId,
      project_id: projectId,
      env_id: envId,
      service_name: 'db',
      instance_id: instanceId,
      db_name: dbName,
      db_user: owner,
      class: 'db.p1',
      desired_roles: [{ name: 'app', grants: 'readwrite' }],
      storage_gb: 1,
    });

    service = orchestrator();
    await service.reconcile();
    expect((await tenant()).status).toBe('ready');

    const sql = await connect('owner');
    await sql`CREATE TABLE notes (id serial PRIMARY KEY, body text)`;
    await sql`CREATE TABLE filler (body text) WITH (autovacuum_enabled = false)`;
    await sql.end();
    app = await connect('app');
  }, 60_000);

  afterEach(async () => {
    for (const client of open.splice(0)) if (client !== app) await client.end({ timeout: 1 });
  });

  afterAll(async () => {
    if (!db) return;
    await app?.end({ timeout: 1 });
    await db`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${dbName}`;
    await db.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
    await db`DELETE FROM managed_db_tenants WHERE id = ${tenantId}`;
    await db`DELETE FROM managed_db_instances WHERE id IN (${instanceId}, ${largerInstanceId})`;
    await db`DELETE FROM events WHERE project_id = ${projectId}`;
    await db`DELETE FROM environments WHERE id = ${envId}`;
    await db`DELETE FROM projects WHERE id = ${projectId}`;
    await db`DELETE FROM orgs WHERE id = ${orgId}`;
    for (const role of [`${owner}-app`, owner, platform]) await db.unsafe(`DROP ROLE IF EXISTS "${role}"`);
    await db.end({ timeout: 1 });
    rmSync(files, { recursive: true, force: true });
    process.env.DATABASE_URL = originalUrl;
    vi.restoreAllMocks();
  }, 60_000);

  it('measures a database with room, and leaves it and its sessions alone', async () => {
    await wakePool();
    const [{ pid }] = await app<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;

    expect(await look()).toBe('ok');

    const row = await tenant();
    expect(Number(row.storage_used_bytes)).toBeGreaterThan(MIB);
    expect(row.storage_measured_at).toBeInstanceOf(Date);
    expect(await outcome(app`INSERT INTO notes (body) VALUES ('first')`)).toBeNull();
    expect(await db`SELECT 1 FROM pg_stat_activity WHERE pid = ${pid}`).toHaveLength(1);
    expect(await events()).toEqual([]);
  });

  it('warns once at 80%, and writes go on', async () => {
    await fillTo(840);

    expect(await look()).toBe('warning');
    expect(await look()).toBe('warning');

    expect(await outcome(app`INSERT INTO notes (body) VALUES ('second')`)).toBeNull();
    expect(await events()).toMatchObject([{
      type: 'system.db.storage.warning',
      env_name: 'test',
      payload_json: { tenant_id: tenantId, service: 'db', storage_gb: 1, writes: 'on' },
    }]);
  }, 60_000);

  it('stops new writes at the size, for sessions open before it too, and lets reads finish', async () => {
    await fillTo(1025);
    await wakePool();
    const reader = await connect('app');
    const [{ pid: readerPid }] = await reader<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    // Sent now: the client otherwise waits for someone to want the answer.
    const reading = reader<{ notes: string }[]>`SELECT count(*) AS notes, pg_sleep(4) FROM notes`.execute();
    // One statement that has written some rows and goes on writing.
    const writer = await connect('app');
    const writing = outcome(writer`INSERT INTO notes (body) SELECT 'late' || pg_sleep(0.2)::text FROM generate_series(1, 20)`);
    // Transactions that have written and pause before they write again: the app's, and Eve's own as the owner.
    const pausing = (body: string) =>
      `BEGIN; INSERT INTO notes (body) VALUES ('${body}');\n\\! sleep 1.5\nINSERT INTO notes (body) VALUES ('${body} again'); COMMIT;`;
    const halfway = runPsql('app', pausing('half'));
    const evesWork = runPsql('eve-platform', pausing('eve'));
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(await look()).toBe('full');
    expect(await db`SELECT 1 FROM pg_stat_activity WHERE pid = ${readerPid} AND state = 'active'`).toHaveLength(1);

    // The read that was running gives its answer, and Eve's own work is done. The app's writes are ended and leave nothing.
    expect(Number((await reading)[0].notes)).toBe(2);
    expect(['57P01', 'CONNECTION_CLOSED']).toContain(await writing);
    expect(await halfway).not.toBe(0);
    expect(await evesWork).toBe(0);
    expect((await app<{ body: string }[]>`SELECT body FROM notes ORDER BY id`).map((note) => note.body))
      .toEqual(['first', 'second', 'eve', 'eve again']);
    // Its session, older than the change, is ended by the next look, now that it is idle.
    await look();
    expect(await db`SELECT 1 FROM pg_stat_activity WHERE pid = ${readerPid}`).toHaveLength(0);

    // The pool goes on reading, and is refused its writes, whichever connection it takes.
    for (let i = 0; i < 6; i++) {
      expect(await outcome(app`SELECT count(*) FROM notes`)).toBeNull();
      expect(await outcome(app`INSERT INTO notes (body) VALUES ('no')`)).toBe(READ_ONLY);
    }
    expect(await outcome(reader`INSERT INTO notes (body) VALUES ('no')`)).toBe(READ_ONLY);
    const sql = await connect('owner');
    expect(await outcome(sql`INSERT INTO notes (body) VALUES ('no')`)).toBe(READ_ONLY);
    expect(await outcome(sql`CREATE TABLE more (id int)`)).toBe(READ_ONLY);

    const seen = (await events()).map((event) => event.type);
    expect(seen).toEqual(['system.db.storage.warning', 'system.db.storage.full']);
    expect((await events())[1].payload_json).toMatchObject({ storage_gb: 1, writes: 'stopped' });
  }, 60_000);

  it('ends no session that began after writes stopped', async () => {
    await wakePool();
    const [{ pid }] = await app<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;

    expect(await look()).toBe('full');

    expect(await db`SELECT 1 FROM pg_stat_activity WHERE pid = ${pid}`).toHaveLength(1);
  });

  it('puts the setting back when the owner takes it off, and ends the sessions that slipped in', async () => {
    const sql = await connect('owner');
    await sql.unsafe('SET default_transaction_read_only = off');
    await sql.unsafe(`ALTER DATABASE "${dbName}" RESET default_transaction_read_only`);
    const slipped = await connect('app');
    expect(await outcome(slipped`INSERT INTO notes (body) VALUES ('slipped in')`)).toBeNull();

    expect(await look()).toBe('full');

    expect(await outcome(slipped`SELECT 1`)).toBeNull();
    expect(await outcome(slipped`INSERT INTO notes (body) VALUES ('no')`)).toBe(READ_ONLY);
  });

  it("goes on with Eve's own work when full: snapshot, restore, new passwords", async () => {
    const before = await app<{ body: string }[]>`SELECT body FROM notes ORDER BY id`;
    const taken = await executeSnapshot(await dbConfig(), store);
    expect(taken.sizeBytes).toBeGreaterThan(1000);

    const lost = await connect('owner');
    await lost.begin('read write', (tx) => tx.unsafe('DELETE FROM notes'));
    await executeRestore(await dbConfig(), store);
    const after = await connect('app');
    expect(await after<{ body: string }[]>`SELECT body FROM notes ORDER BY id`).toEqual(before);

    await db`UPDATE managed_db_tenants SET status = 'rotating' WHERE id = ${tenantId}`;
    await service.reconcile();
    expect((await tenant()).status).toBe('ready');
    const renewed = await connect('owner');
    expect(await outcome(renewed`SELECT count(*) FROM notes`)).toBeNull();
    expect(await outcome(renewed`INSERT INTO notes (body) VALUES ('no')`)).toBe(READ_ONLY);

    await app.end({ timeout: 1 });
    app = await connect('app');
  }, 120_000);

  it('lets the owner clear space, and writing comes back by itself', async () => {
    await wakePool();
    expect(await outcome(app`INSERT INTO notes (body) VALUES ('no')`)).toBe(READ_ONLY);
    const sql = await connect('owner');
    await sql.begin('read write', (tx) => tx.unsafe('TRUNCATE filler'));

    expect(await look()).toBe('ok');

    // The same pool, never told, on connections it had while the database was full.
    await writesAgain(app, 'back');
    expect((await events()).at(-1)).toMatchObject({ type: 'system.db.storage.resumed', payload_json: { writes: 'on' } });

    // With no older session left there is nothing more to look for.
    await look();
    expect((await tenant()).storage_writes_changed_at).toBeNull();
  }, 60_000);

  it('lets writes back when the size is raised, before the deploy that raised it goes on', async () => {
    await fillTo(1025);
    expect(await look()).toBe('full');
    await expect(managedDb.syncTenantStorage(tenantId, 5)).rejects.toThrow(/asks for 5Gi.*4 Gi free of the 4 Gi/);
    expect(await outcome(app`INSERT INTO notes (body) VALUES ('no')`)).toBe(READ_ONLY);

    await managedDb.syncTenantStorage(tenantId, 2);
    await db`UPDATE managed_db_tenants SET status = 'modifying' WHERE id = ${tenantId}`;
    await service.reconcile();
    await noticed();

    expect(await tenant()).toMatchObject({ status: 'ready', storage_gb: 2, storage_state: 'ok' });
    await writesAgain(app, 'raised');
    // Back to the earlier size, which it has outgrown: it keeps the one it has.
    expect(await managedDb.syncTenantStorage(tenantId, 1)).toMatchObject({ storage_gb: 2 });
  }, 60_000);

  it('leaves nothing read-only when it is killed as it stops writes, and the size is then taken away', async () => {
    const before = (await events()).length;
    const killed = orchestrator();
    queriesOf(killed).recordTenantStorage = async () => { throw new Error('killed'); };
    await sizeIs(1);
    await killed.holdStorage();
    expect(await setReadOnly()).toBe(true);

    await managedDb.syncTenantStorage(tenantId, null);
    expect(await look()).toBe('ok');

    expect(await setReadOnly()).toBe(false);
    await writesAgain(app, 'after a kill');
    // The app was refused its writes meanwhile, so its owner hears that they are back.
    expect(await toldSince(before)).toEqual(['resumed']);
  }, 60_000);

  it('goes on where it was killed as it stops writes, and tells it once', async () => {
    const before = (await events()).length;
    const killed = orchestrator();
    queriesOf(killed).recordTenantStorage = async () => { throw new Error('killed'); };
    await sizeIs(1);
    await killed.holdStorage();

    expect(await look()).toBe('full');
    expect(await look()).toBe('full');
    expect(await toldSince(before)).toEqual(['full']);

    await sizeIs(2);
    expect(await look()).toBe('ok');
    await writesAgain(app, 'on again');
    expect(await toldSince(before)).toEqual(['full', 'resumed']);
  }, 60_000);

  it('leaves nothing read-only when two orchestrators overlap as the size is taken away', async () => {
    const before = (await events()).length;
    const other = orchestrator();
    const own = queriesOf(other);
    const record = own.recordTenantStorage.bind(own);
    let goOn = () => {};
    const paused = new Promise<void>((reached) => {
      own.recordTenantStorage = async (...args) => {
        own.recordTenantStorage = record;
        reached();
        await new Promise<void>((resolve) => { goOn = resolve; });
        return record(...args);
      };
    });
    await sizeIs(1);
    const looking = other.holdStorage();
    await paused;

    // It has stopped writes and not said so yet, when a deploy takes the size away and the other looks.
    await managedDb.syncTenantStorage(tenantId, null);
    await service.holdStorage();
    goOn();
    await looking;
    await noticed();

    expect(await setReadOnly()).toBe(false);
    expect((await tenant()).storage_state).toBe('ok');
    await writesAgain(app, 'after an overlap');
    expect(await toldSince(before)).toEqual(['resumed']);
  }, 60_000);

  it.each(['dies', 'loses its connection'])(
    'makes no setting for a size that is gone by then, when it %s next',
    async (end) => {
      const before = (await events()).length;
      const itsOwn = createDb(testDbUrl!);
      const first = orchestrator(itsOwn);
      const own = queriesOf(first);
      const claim = own.claimTenantStorageFull.bind(own);
      let goOn = () => {};
      const paused = new Promise<void>((reached) => {
        own.claimTenantStorageFull = async (...args) => {
          const claimed = await claim(...args);
          reached();
          await new Promise<void>((resolve) => { goOn = resolve; });
          return claimed;
        };
      });
      await sizeIs(1);
      const looking = first.holdStorage();
      await paused;

      // The row says full, and the setting is still to be made, when a deploy takes the size away and another looks.
      await managedDb.syncTenantStorage(tenantId, null);
      await service.holdStorage();
      expect((await tenant()).storage_state).toBe('ok');
      if (end === 'loses its connection') await itsOwn.end({ timeout: 0 });
      else own.recordTenantStorage = own.findTenantById = async () => { throw new Error('killed'); };
      goOn();
      await looking.catch(() => {});

      expect(await setReadOnly()).toBe(false);
      await writesAgain(app, end);
      expect(await toldSince(before)).toEqual([]);
      await itsOwn.end({ timeout: 0 });
    },
    60_000,
  );

  it('ends no session when space is cleared before the setting could be made', async () => {
    const before = (await events()).length;
    const commit = await leaveOpen("SET statement_timeout = '5min'");
    try {
      await sizeIs(1);
      await service.holdStorage();
      expect(await tenant()).toMatchObject({ storage_state: 'full', storage_writes_changed_at: null });
    } finally {
      await commit();
    }
    await wakePool();
    const sessions = () => db`SELECT pid FROM pg_stat_activity WHERE datname = ${dbName} AND application_name = 'app' ORDER BY pid`;
    const open = await sessions();
    expect(open.length).toBeGreaterThan(0);

    await sizeIs(2);
    expect(await look()).toBe('ok');

    expect(await sessions()).toEqual(open);
    expect(await toldSince(before)).toEqual([]);
  }, 60_000);

  it('tells each change once when two orchestrators look at the same time', async () => {
    const before = (await events()).length;
    const other = orchestrator();
    for (const [gb, state] of [[1, 'full'], [2, 'ok'], [1, 'full'], [2, 'ok'], [1, 'full'], [2, 'ok']] as const) {
      await sizeIs(gb);
      await Promise.all([service.holdStorage(), other.holdStorage()]);
      expect((await tenant()).storage_state).toBe(state);
      expect(await setReadOnly()).toBe(state === 'full');
    }
    expect(await toldSince(before)).toEqual(['full', 'resumed', 'full', 'resumed', 'full', 'resumed']);
    await noticed();
    await writesAgain(app, 'after both');
  }, 60_000);

  it("waits no more than a moment for a change to the database's settings that is left open", async () => {
    const before = (await events()).length;
    let commit = await leaveOpen("SET statement_timeout = '10min'");
    try {
      await sizeIs(1);
      const looking = service.holdStorage();
      await new Promise((resolve) => setTimeout(resolve, 500));
      // Nor does a deploy wait for it.
      expect(await doneWithin(500, managedDb.syncTenantStorage(tenantId, 1))).toBe(true);
      expect(await doneWithin(6_000, looking)).toBe(true);
      expect(await setReadOnly()).toBe(false);
      expect(await toldSince(before)).toEqual([]);
      await commit();
      expect(await look()).toBe('full');
      expect(await toldSince(before)).toEqual(['full']);

      // Raised, with the like left open again: the deploy goes on, and writes come back at a later look.
      commit = await leaveOpen("SET statement_timeout = '20min'");
      await sizeIs(2);
      await db`UPDATE managed_db_tenants SET status = 'modifying' WHERE id = ${tenantId}`;
      expect(await doneWithin(8_000, service.reconcile())).toBe(true);
      expect((await tenant()).status).toBe('ready');
    } finally {
      await commit();
    }
    expect(await look()).toBe('ok');
    await writesAgain(app, 'let back');
    expect(await toldSince(before)).toEqual(['full', 'resumed']);
  }, 60_000);

  it('is not a member of a declared role once it has ended its sessions', async () => {
    const other = await connect('app');
    const [{ pid }] = await other<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    await sizeIs(1);
    expect(await look()).toBe('full');

    expect(await db`SELECT 1 FROM pg_stat_activity WHERE pid = ${pid}`).toHaveLength(0);
    expect(await db`
      SELECT 1 FROM pg_roles r WHERE r.rolname = ${`${owner}-app`} AND pg_has_role(${platform}::name, r.oid, 'USAGE')
    `).toHaveLength(0);
  }, 60_000);

  it("does not go on ending new sessions when the server's clock has gone back", async () => {
    await sizeIs(1);
    expect(await look()).toBe('full');
    await db`UPDATE managed_db_tenants SET storage_writes_changed_at = clock_timestamp() + interval '1 hour' WHERE id = ${tenantId}`;
    await service.holdStorage();
    await new Promise((resolve) => setTimeout(resolve, 300));

    const later = await connect('app');
    const [{ pid }] = await later<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    await service.holdStorage();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await db`SELECT 1 FROM pg_stat_activity WHERE pid = ${pid}`).toHaveLength(1);

    await sizeIs(2);
    expect(await look()).toBe('ok');
    await writesAgain(app, 'on time');
  }, 60_000);

  it('leaves an instance that is away until the next beat, and measures the others', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const beat = orchestrator();
    const own = queriesOf(beat);
    const away = { ...(await managedDb.findInstanceById(instanceId))!, id: 'mdbi_away', port: 1 };
    const here = own.listInstances;
    own.listInstances = async () => [away, ...(await here())];
    const mine = own.listTenantsByInstance;
    const row = await tenant();
    own.listTenantsByInstance = async (id) =>
      (id === away.id ? ['a', 'b', 'c'].map((name) => ({ ...row, id: `mdbt_${name}` })) : mine(id));
    const find = own.findTenantById;
    own.findTenantById = async (id) => (['mdbt_a', 'mdbt_b', 'mdbt_c'].includes(id) ? { ...row, id } : find(id));
    const measured = (await tenant()).storage_measured_at!;
    try {
      await beat.holdStorage();
      expect(error).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/mdbi_away.*until the next beat/));
    } finally {
      error.mockRestore();
    }
    expect((await tenant()).storage_measured_at!.getTime()).toBeGreaterThan(measured.getTime());
  });

  it('lifts what it set when the size is taken away on a full database', async () => {
    await db`UPDATE managed_db_tenants SET storage_gb = 1, storage_measured_at = NULL WHERE id = ${tenantId}`;
    expect(await look()).toBe('full');

    await managedDb.syncTenantStorage(tenantId, null);

    expect(await look()).toBe('ok');
    await writesAgain(app, 'no size');
    // From here the setting is the owner's own.
    const sql = await connect('owner');
    await sql.unsafe(`ALTER DATABASE "${dbName}" SET default_transaction_read_only = on`);
    await look();
    const later = await connect('app');
    expect(await outcome(later`INSERT INTO notes (body) VALUES ('no')`)).toBe(READ_ONLY);
    // A size it fits in makes it Eve's again: the way out for a database left read-only.
    await managedDb.syncTenantStorage(tenantId, 2);
    await look();
    await managedDb.syncTenantStorage(tenantId, null);
    await look();
    expect(await setReadOnly()).toBe(false);
    await writesAgain(app, 'left read-only no more');
  });

  it('scales the class with its connection limits, and keeps one the operator set', async () => {
    await db.unsafe(`ALTER ROLE "${owner}-app" CONNECTION LIMIT 7`);
    await db`UPDATE managed_db_tenants SET status = 'modifying', desired_class = 'db.p2' WHERE id = ${tenantId}`;
    await service.reconcile();

    expect(await tenant()).toMatchObject({
      status: 'ready', class: 'db.p2', desired_class: null, instance_id: largerInstanceId, last_error_code: null,
    });
    const [limits] = await db`
      SELECT (SELECT datconnlimit FROM pg_database WHERE datname = ${dbName}) AS database,
             (SELECT rolconnlimit FROM pg_roles WHERE rolname = ${owner}) AS owner,
             (SELECT rolconnlimit FROM pg_roles WHERE rolname = ${`${owner}-app`}) AS app
    `;
    expect(limits).toEqual({ database: 105, owner: 100, app: 7 });
  });

  it('stays at its class, in use, when a change to the database is left open', async () => {
    await db`UPDATE managed_db_tenants SET status = 'modifying', desired_class = 'db.p1' WHERE id = ${tenantId}`;
    const commit = await leaveOpen('CONNECTION LIMIT 50');
    try {
      expect(await doneWithin(8_000, service.reconcile())).toBe(true);
    } finally {
      await commit();
    }
    expect(await tenant()).toMatchObject({
      status: 'ready', class: 'db.p2', desired_class: null, last_error_code: 'lock_timeout',
      last_error_message: expect.stringMatching(/Not scaled, still db.p2/),
    });
  }, 60_000);

  it('stays at its class, in use, when no instance offers the one asked for', async () => {
    await db`UPDATE managed_db_tenants SET status = 'modifying', desired_class = 'db.p3' WHERE id = ${tenantId}`;
    await service.reconcile();

    expect(await tenant()).toMatchObject({
      status: 'ready', class: 'db.p2', desired_class: null, last_error_code: 'class_unavailable',
      last_error_message: expect.stringMatching(/no managed DB instance offers class "db.p3" \(offered: .*db\.p1, db\.p2/),
    });
  });

  it('drops a full database', async () => {
    await db`
      UPDATE managed_db_tenants
      SET storage_gb = 1, storage_measured_at = NULL, snapshot_on_delete = false, last_error_code = NULL
      WHERE id = ${tenantId}
    `;
    expect(await look()).toBe('full');

    await managedDb.softDeleteTenant(tenantId);
    await service.reconcile();

    expect((await tenant()).status).toBe('deleted');
    expect(await db`SELECT 1 FROM pg_database WHERE datname = ${dbName}`).toHaveLength(0);
  }, 60_000);
});
