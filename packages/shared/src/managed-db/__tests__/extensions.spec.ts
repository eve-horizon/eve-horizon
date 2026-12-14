import { afterEach, describe, expect, it } from 'vitest';
import {
  getManagedDbExtensionValidationError,
  getSupportedExtensionDefinition,
  isUntrustedManagedDbExtension,
  managedDbTenantNeverHandedOver,
  normalizeManagedDbExtensions,
  parseEnabledPreloadExtensions,
  quotePostgresIdentifier,
  sharedPreloadLibrariesContains,
  untrustedManagedDbExtensionError,
} from '../extensions.js';

describe('managed DB extension registry', () => {
  it('normalizes requested extensions into allowlist order', () => {
    expect(normalizeManagedDbExtensions(['pg_trgm', 'postgis', 'pgvector'])).toEqual([
      'postgis',
      'pgvector',
      'pg_trgm',
    ]);
  });

  it('maps manifest names to canonical Postgres extension names', () => {
    expect(getSupportedExtensionDefinition('pgvector')).toMatchObject({
      extname: 'vector',
    });
    expect(getSupportedExtensionDefinition('pg_cron')).toMatchObject({
      mode: 'preload',
      extname: 'pg_cron',
      preloadName: 'pg_cron',
      installScope: 'instance_admin_db',
    });
    expect(getSupportedExtensionDefinition('postgis')).toMatchObject({
      extname: 'postgis',
    });
  });

  it('requires explicit provider gating for preload extensions', () => {
    expect(() => normalizeManagedDbExtensions(['pg_cron'])).toThrow(/provider preload support/i);
    expect(normalizeManagedDbExtensions(['pg_cron'], {
      enabledPreloadExtensions: ['pg_cron'],
    })).toEqual(['pg_cron']);
  });

  it('parses enabled preload extensions from comma-separated config', () => {
    expect(parseEnabledPreloadExtensions(undefined)).toEqual([]);
    expect(parseEnabledPreloadExtensions('pg_cron,unknown')).toEqual(['pg_cron']);
    expect(parseEnabledPreloadExtensions('*')).toEqual(['pg_cron']);
  });

  it('checks shared_preload_libraries exactly', () => {
    expect(sharedPreloadLibrariesContains('pg_stat_statements, pg_cron', 'pg_cron')).toBe(true);
    expect(sharedPreloadLibrariesContains('pg_cron_extra', 'pg_cron')).toBe(false);
    expect(sharedPreloadLibrariesContains('', 'pg_cron')).toBe(false);
  });

  it('quotes Postgres identifiers safely', () => {
    expect(quotePostgresIdentifier('postgis')).toBe('"postgis"');
    expect(quotePostgresIdentifier('weird"name')).toBe('"weird""name"');
  });
});

/**
 * Eve installs a tenant's extensions as its platform login, inside the
 * tenant's own database, into "public", which the tenant can write once it
 * has the database. An extension PostgreSQL does not mark trusted has an
 * install script nobody vouches for in that setting, so Eve installs one only
 * into a database its project has never had. Validation accepts the names;
 * the deploy and the reconciler decide by the tenant's record.
 */
describe('extensions PostgreSQL does not mark trusted', () => {
  const OPT_IN = 'EVE_MANAGED_DB_ALLOW_UNTRUSTED_EXTENSIONS';

  afterEach(() => {
    delete process.env[OPT_IN];
  });

  it('accepts postgis and pgvector in a manifest, with or without the opt-in', () => {
    for (const value of [undefined, '', '1', 'true']) {
      if (value === undefined) delete process.env[OPT_IN];
      else process.env[OPT_IN] = value;
      expect(getManagedDbExtensionValidationError('postgis')).toBeNull();
      expect(getManagedDbExtensionValidationError('pgvector')).toBeNull();
    }
  });

  it('knows which declarable extensions are untrusted', () => {
    expect(isUntrustedManagedDbExtension('postgis')).toBe(true);
    expect(isUntrustedManagedDbExtension('pgvector')).toBe(true);
    for (const extension of ['pg_trgm', 'btree_gist', 'hstore', 'citext', 'pg_cron'] as const) {
      expect(isUntrustedManagedDbExtension(extension)).toBe(false);
    }
  });

  it('counts a database as never handed over only when its record says so', () => {
    expect(managedDbTenantNeverHandedOver({ credential_secret_ref: null, ready_at: null })).toBe(true);
    expect(managedDbTenantNeverHandedOver({ credential_secret_ref: 'postgres://u:p@h/db', ready_at: null })).toBe(false);
    expect(managedDbTenantNeverHandedOver({ credential_secret_ref: null, ready_at: new Date() })).toBe(false);
    // A record without the fields is treated as in use.
    expect(managedDbTenantNeverHandedOver({})).toBe(false);
    expect(managedDbTenantNeverHandedOver({ credential_secret_ref: null })).toBe(false);
  });

  it('explains the refusal: new databases only, and the dangerous opt-in by name', () => {
    const error = untrustedManagedDbExtensionError('postgis');
    expect(error).toMatch(/not marked trusted/);
    expect(error).toMatch(/only into a new database/);
    expect(error).toContain(`${OPT_IN}=true`);
    expect(error).toMatch(/dangerous/);
  });

  it('accepts the trusted core extensions as before', () => {
    for (const extension of ['pg_trgm', 'btree_gist', 'hstore', 'citext']) {
      expect(getManagedDbExtensionValidationError(extension)).toBeNull();
    }
  });
});
