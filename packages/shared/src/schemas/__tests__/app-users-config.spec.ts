import { describe, expect, it } from 'vitest';
import { ProjectAuthConfigSchema } from '../manifest.js';
import { AppAuthContextAuthConfigSchema } from '../auth.js';
import { clampJobTokenPermissions } from '../../permissions.js';

describe('x-eve.auth.app_users', () => {
  it('is absent unless the manifest sets it, and off with defaults when it does', () => {
    expect(ProjectAuthConfigSchema.parse({})).not.toHaveProperty('app_users');
    expect(ProjectAuthConfigSchema.parse({ app_users: {} }).app_users).toEqual({ enabled: false, link_ttl_minutes: 60, session_days: 30 });
  });

  it('needs a callback path when enabled', () => {
    expect(ProjectAuthConfigSchema.safeParse({ app_users: { enabled: true } }).success).toBe(false);
    const parsed = ProjectAuthConfigSchema.parse({ app_users: { enabled: true, callback_path: '/auth/eve/callback', max: 100 } });
    expect(parsed.app_users).toMatchObject({ enabled: true, callback_path: '/auth/eve/callback', max: 100 });
  });

  it('takes only a plain absolute path, never another host', () => {
    for (const callback_path of ['auth/cb', '//evil.example/cb', 'https://evil.example/cb', '/cb?next=x', '/cb#x', '/a b']) {
      expect(ProjectAuthConfigSchema.safeParse({ app_users: { enabled: true, callback_path } }).success, callback_path).toBe(false);
    }
  });

  it('bounds link and session lifetimes', () => {
    expect(ProjectAuthConfigSchema.safeParse({ app_users: { enabled: true, callback_path: '/cb', link_ttl_minutes: 1441 } }).success).toBe(false);
    expect(ProjectAuthConfigSchema.safeParse({ app_users: { enabled: true, callback_path: '/cb', session_days: 91 } }).success).toBe(false);
    expect(ProjectAuthConfigSchema.safeParse({ app_users: { enabled: true, callback_path: '/cb', extra: 1 } }).success).toBe(false);
  });

  it('is not part of the public app context', () => {
    expect(Object.keys(AppAuthContextAuthConfigSchema.shape)).not.toContain('app_users');
  });
});

describe('job tokens', () => {
  it('never carry app_users permissions, whoever starts the job', () => {
    expect(clampJobTokenPermissions(['jobs:read', 'app_users:read', 'app_users:write'], { hasActor: true })).toEqual(['jobs:read']);
    expect(clampJobTokenPermissions(['app_users:write'], { hasActor: false })).toEqual([]);
  });
});
