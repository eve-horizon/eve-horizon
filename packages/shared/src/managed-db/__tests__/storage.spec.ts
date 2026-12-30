import { describe, expect, it } from 'vitest';
import { CreateEnvironmentRequestSchema, UpdateEnvironmentRequestSchema } from '../../schemas/environment.js';
import { RegisterManagedDbInstanceRequestSchema } from '../../schemas/managed-db.js';
import { ManifestSchema } from '../../schemas/manifest.js';
import {
  BYTES_PER_GB,
  formatManagedDbStorage,
  managedDbServerStorageGb,
  managedDbStorageState,
  parseManagedDbStorage,
} from '../storage.js';

function parseManifest(storage?: unknown) {
  return ManifestSchema.safeParse({
    schema: 'eve/compose/v2',
    services: {
      db: {
        'x-eve': { role: 'managed_db', managed: { class: 'db.p1', ...(storage === undefined ? {} : { storage }) } },
      },
    },
  });
}

describe('managed DB storage in the manifest', () => {
  it('has no size when none is declared', () => {
    const parsed = parseManifest();
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.services?.db?.['x-eve']?.managed?.storage).toBeUndefined();
  });

  it.each(['1Gi', '40Gi', '1200Gi'])('accepts %s', (storage) => {
    const parsed = parseManifest(storage);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.services?.db?.['x-eve']?.managed?.storage).toBe(storage);
  });

  it.each([
    ['zero', '0Gi'],
    ['a fraction', '1.5Gi'],
    ['a negative', '-1Gi'],
    ['another unit', '500Mi'],
    ['decimal gigabytes', '40G'],
    ['no unit', '40'],
    ['a bare number', 40],
    ['a leading zero', '040Gi'],
    ['a space', '40 Gi'],
    ['nothing', ''],
  ])('refuses %s, saying what a size looks like', (_what, storage) => {
    const parsed = parseManifest(storage);
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues[0].message).toContain('whole number of Gi above 0');
  });
});

describe('managed DB storage values', () => {
  it('reads a size as whole GB', () => {
    expect(parseManagedDbStorage('40Gi')).toBe(40);
    expect(parseManagedDbStorage(undefined)).toBeNull();
    expect(parseManagedDbStorage('40')).toBeNull();
  });

  it('reads what a server has to give, and nothing when its operator has not said', () => {
    expect(managedDbServerStorageGb({ max_tenants: 50, storage_gb: 200 })).toBe(200);
    expect(managedDbServerStorageGb({ max_tenants: 50 })).toBeNull();
    expect(managedDbServerStorageGb({ storage_gb: '200' })).toBeNull();
    expect(managedDbServerStorageGb(null)).toBeNull();
  });

  it('writes bytes in the unit sizes are declared in', () => {
    expect(formatManagedDbStorage(12.34 * BYTES_PER_GB)).toBe('12.3 Gi');
    expect(formatManagedDbStorage(40 * BYTES_PER_GB)).toBe('40 Gi');
    expect(formatManagedDbStorage(300 * 1024 ** 2)).toBe('300 Mi');
  });
});

describe('managedDbStorageState', () => {
  const gb = (value: number) => value * BYTES_PER_GB;

  it('holds nothing to a size when none is declared', () => {
    expect(managedDbStorageState(gb(900), null, 'ok')).toBe('ok');
    expect(managedDbStorageState(gb(900), null, 'full')).toBe('ok');
  });

  it('warns from 80% and is full at the size', () => {
    expect(managedDbStorageState(gb(7.99), 10, 'ok')).toBe('ok');
    expect(managedDbStorageState(gb(8), 10, 'ok')).toBe('warning');
    expect(managedDbStorageState(gb(9.99), 10, 'warning')).toBe('warning');
    expect(managedDbStorageState(gb(10), 10, 'warning')).toBe('full');
  });

  it('leaves a state only once clear of it, by 5% or half a GB at most', () => {
    expect(managedDbStorageState(gb(9.6), 10, 'full')).toBe('full');
    expect(managedDbStorageState(gb(9.4), 10, 'full')).toBe('warning');
    expect(managedDbStorageState(gb(7.6), 10, 'warning')).toBe('warning');
    expect(managedDbStorageState(gb(7.4), 10, 'warning')).toBe('ok');
    expect(managedDbStorageState(gb(99.6), 100, 'full')).toBe('full');
    expect(managedDbStorageState(gb(99.4), 100, 'full')).toBe('warning');
  });

  it('judges a new size afresh, so a raise of any amount lets writes back', () => {
    expect(managedDbStorageState(gb(10.8), 11, null)).toBe('warning');
    expect(managedDbStorageState(gb(10.8), 11, 'full')).toBe('full');
  });
});

describe('a size in the wrong place, or one Eve cannot read', () => {
  const managed = { 'x-eve': { role: 'managed_db', managed: { class: 'db.p1' } } };
  const manifest = (overrides: Record<string, unknown>) => ManifestSchema.safeParse({
    schema: 'eve/compose/v2', services: { db: managed }, environments: { staging: { overrides } },
  });
  const sized = { db: { 'x-eve': { managed: { storage: '10Gi' } } } };

  it("refuses a size in a manifest's environment overrides, saying where it goes", () => {
    const parsed = manifest({ services: sized });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0].message).toContain('declare it as services.db.x-eve.managed.storage');
      expect(parsed.error.issues[0].path).toEqual(['environments', 'staging', 'overrides']);
    }
  });

  it('refuses it in the overrides stored on an environment, in either form', () => {
    for (const overrides of [{ services: sized }, sized]) {
      expect(UpdateEnvironmentRequestSchema.safeParse({ overrides }).success).toBe(false);
      expect(CreateEnvironmentRequestSchema.safeParse({ name: 'staging', type: 'persistent', overrides }).success).toBe(false);
    }
  });

  it('leaves every other override as it was', () => {
    const overrides = {
      services: { db: { 'x-eve': { managed: { class: 'db.p2' } } }, web: { environment: { STORAGE: '10Gi' }, storage: { size: '10Gi' } } },
    };
    expect(manifest(overrides).success).toBe(true);
    expect(UpdateEnvironmentRequestSchema.safeParse({ overrides }).success).toBe(true);
  });

  it.each([0, -5, 1.5, '200', '200Gi', true])('refuses an instance whose storage_gb is %j', (storage_gb) => {
    const parsed = RegisterManagedDbInstanceRequestSchema.safeParse({ ...instance, capacity_json: { max_tenants: 5, storage_gb } });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues[0].message).toMatch(/must be a whole number of GB above 0, e.g. 200, and is/);
  });

  it('takes an instance that says it as a number, or not at all', () => {
    for (const capacity_json of [undefined, {}, { max_tenants: 5 }, { storage_gb: 200 }]) {
      expect(RegisterManagedDbInstanceRequestSchema.safeParse({ ...instance, capacity_json }).success).toBe(true);
    }
  });
});

const instance = {
  provider: 'local', provider_instance_id: 'reporting', region: 'local', engine_version: '16', host: 'db.internal', instance_class: 'db.p1',
};
