import postgres from 'postgres';
import { applyMigrations, listMigrations, resetSchema } from '@eve/migrate';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { handleDb } from '../src/commands/db';

/**
 * A managed database at its storage size is read-only by default. What is run
 * on purpose through the migration runner and `eve db --url` still writes.
 *
 * Needs a Postgres whose login is a superuser: set TEST_DATABASE_URL. The
 * spec creates and drops its own database.
 */

const testDbUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!testDbUrl)('a database that is read-only by default (real Postgres)', () => {
  const database = `eve_full_${Math.random().toString(36).slice(2, 8)}`;
  const target = new URL(testDbUrl ?? 'postgres://localhost');
  target.pathname = `/${database}`;
  target.searchParams.set('client_min_messages', 'warning');
  const url = target.toString();
  let server: postgres.Sql;

  const migrations = [
    { name: '20260101000000_create_notes.sql', sql: 'CREATE TABLE notes (id int); INSERT INTO notes VALUES (1);' },
  ];

  const eveDbSql = (sql: string, flags: Record<string, unknown> = {}) =>
    handleDb('sql', [], { url, sql, json: true, ...flags } as never, { apiUrl: 'http://example.test' } as never);

  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    server = postgres(testDbUrl!, { max: 1 });
    await server.unsafe(`CREATE DATABASE ${database}`);
    await server.unsafe(`ALTER DATABASE ${database} SET default_transaction_read_only = on`);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (!server) return;
    await server.unsafe(`DROP DATABASE IF EXISTS ${database}`);
    await server.end();
  });

  it('refuses a write that does not ask to', async () => {
    const app = postgres(url, { max: 1 });
    try {
      await expect(app`CREATE TABLE notes (id int)`).rejects.toMatchObject({ code: '25006' });
    } finally {
      await app.end();
    }
  });

  it('applies migrations, and finds them applied', async () => {
    await expect(applyMigrations({ connectionUrl: url, migrations })).resolves.toMatchObject([{ applied: true }]);
    await expect(applyMigrations({ connectionUrl: url, migrations })).resolves.toMatchObject([{ applied: false }]);
    await expect(listMigrations({ connectionUrl: url })).resolves.toHaveLength(1);
  });

  it('writes with "eve db sql --url --write", and not without --write', async () => {
    await expect(eveDbSql('DELETE FROM notes')).rejects.toMatchObject({ code: '25006' });
    await eveDbSql('DELETE FROM notes', { write: true });

    const [{ left }] = await postgres(url, { max: 1, idle_timeout: 1 })<{ left: string }[]>`SELECT count(*) AS left FROM notes`;
    expect(left).toBe('0');
  });

  it('resets the schema', async () => {
    await resetSchema(url);
    await expect(listMigrations({ connectionUrl: url })).resolves.toEqual([]);
  });
});
