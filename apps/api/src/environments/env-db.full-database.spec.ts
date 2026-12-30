import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, describeConnectionTarget, type Db } from '@eve/db';
import { EnvDbService } from './env-db.service';
import type { SecretsService } from '../secrets/secrets.service';

/**
 * A managed database at its storage size is read-only by default. `eve db`
 * writes there all the same when asked to: that is how an owner clears space,
 * and how a migration goes on. Any other database keeps its own default.
 *
 * Needs a Postgres whose login is a superuser: set TEST_DATABASE_URL. The
 * spec creates and drops its own database and role.
 */

const testDbUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!testDbUrl)('eve db on a database that is full (real Postgres)', () => {
  const suffix = Math.random().toString(36).slice(2, 8);
  const database = `eve_full_${suffix}`;
  const owner = `eve_full_${suffix}_owner`;
  let server: Db;

  const target = new URL(testDbUrl ?? 'postgres://localhost');
  target.username = owner;
  target.password = 'pw';
  target.pathname = `/${database}`;
  const url = target.toString();

  function envDb(managed = true): EnvDbService {
    const service = new EnvDbService({} as never, {} as SecretsService);
    Object.assign(service, {
      resolveEnvDb: async () => ({
        config: { url, schema: null, managed, onPlatformServer: true, target: describeConnectionTarget(url) },
        orgId: 'org_acme',
      }),
      enrichContext: async (context: unknown) => context,
    });
    return service;
  }

  const sql = (text: string, write: boolean, service = envDb()) =>
    service.executeSql('proj_shop', 'dev', text, undefined, write, {} as never);

  const size = async () => Number((await sql('SELECT pg_database_size(current_database()) AS size', false)).rows
    .map((row) => (row as { size: string }).size)[0]);

  beforeAll(async () => {
    server = createDb(testDbUrl!);
    await server.unsafe(`CREATE ROLE "${owner}" LOGIN PASSWORD 'pw'`);
    await server.unsafe(`CREATE DATABASE "${database}" OWNER "${owner}"`);
    await server.unsafe(`ALTER DATABASE "${database}" SET default_transaction_read_only = on`);
  });

  afterAll(async () => {
    if (!server) return;
    await server.unsafe(`DROP DATABASE IF EXISTS "${database}"`);
    await server.unsafe(`DROP ROLE IF EXISTS "${owner}"`);
    await server.end({ timeout: 1 });
  });

  it('runs migrations', async () => {
    const migrations = [{
      name: '20260101000000_create_notes.sql',
      sql: `CREATE TABLE notes (id int PRIMARY KEY, body text);
            INSERT INTO notes SELECT g, repeat('x', 1900) FROM generate_series(1, 4000) g;`,
    }];

    await expect(envDb().migrate('proj_shop', 'dev', migrations, {} as never)).resolves.toMatchObject({ applied: [{}] });
  });

  it('clears space with --write, giving it back when the table is written anew', async () => {
    const before = await size();
    await sql('DELETE FROM notes WHERE id > 10', true);

    // It keeps rows that a transaction still open in the database may read
    // (the server's own analyze, now and then), so it may take a second go.
    await vi.waitFor(async () => {
      await sql('CLUSTER notes USING notes_pkey', true);
      expect(before - await size()).toBeGreaterThan(6 * 1024 ** 2);
    }, { timeout: 15_000, interval: 250 });
  });

  it('still writes nothing without --write', async () => {
    await expect(sql('DELETE FROM notes', false)).rejects.toMatchObject({ message: expect.stringContaining('read-only') });
  });

  it("leaves a database that is not Eve's to its own default", async () => {
    await expect(sql('DELETE FROM notes', true, envDb(false))).rejects.toMatchObject({
      message: expect.stringContaining('read-only'),
    });
  });

  it('lets the owner take the default off', async () => {
    await sql(`ALTER DATABASE "${database}" RESET default_transaction_read_only`, true);
    await expect(sql('DELETE FROM notes', true, envDb(false))).resolves.toMatchObject({ row_count: expect.any(Number) });
  });
});
