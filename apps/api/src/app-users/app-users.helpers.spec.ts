import { describe, expect, it } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import type { AuthUser } from '../auth/auth.types.js';
import { assertCaller, parseLinkToken } from './app-users.service.js';

const base = { user_id: 'user_1', email: 'x@example.com' } as AuthUser;
const service = { ...base, is_service_token: true, project_id: 'proj_a', env_name: 'production' } as AuthUser;

describe('assertCaller', () => {
  it("lets a service token reach only its own environment's app users", () => {
    expect(() => assertCaller(service, 'proj_a', 'production', { serviceOnly: true })).not.toThrow();
    expect(() => assertCaller(service, 'proj_a', 'staging', { serviceOnly: true })).toThrow(ForbiddenException);
    expect(() => assertCaller(service, 'proj_b', 'production', { serviceOnly: false })).toThrow(ForbiddenException);
  });

  it('refuses job, service-principal, app-link and app-audience tokens outright', () => {
    for (const flag of [{ is_job_token: true }, { is_service_principal: true }, { is_app_link_token: true }, { app_audience: 'eve-app:proj_a' }]) {
      expect(() => assertCaller({ ...service, ...flag } as AuthUser, 'proj_a', 'production', { serviceOnly: false })).toThrow(ForbiddenException);
    }
  });

  it('keeps links and sessions for the service token; people may only manage', () => {
    expect(() => assertCaller(base, 'proj_a', 'production', { serviceOnly: true })).toThrow(ForbiddenException);
    expect(() => assertCaller(base, 'proj_a', 'production', { serviceOnly: false })).not.toThrow();
  });
});

describe('parseLinkToken', () => {
  const id = `mlw_${'0'.repeat(26)}`;
  const secret = 'A'.repeat(43);

  it('splits a well-formed token', () => {
    expect(parseLinkToken(`${id}.${secret}`)).toEqual({ id, secret });
  });

  it('refuses anything else, including a legacy wrap id with no secret', () => {
    for (const token of [id, `${id}.${secret}x`, `${id}.${secret.slice(1)}`, `${id}.${secret.slice(1)}=`, `mlw_${'0'.repeat(25)}.${secret}`, ` ${id}.${secret}`]) {
      expect(parseLinkToken(token), token).toBeNull();
    }
  });
});
