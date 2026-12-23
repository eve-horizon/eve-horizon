import 'reflect-metadata';
import { Module, type LoggerService } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Asking for access is open to anyone, and so is asking how a request stands.
 * What one caller writes in a request reaches an admin, and never another
 * caller or the API's log.
 */
const m = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[] }));
vi.mock('@eve/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@eve/db')>(),
  accessRequestQueries: () => ({
    create: async (row: Record<string, unknown>) => {
      const stored = {
        email: null, desired_org_slug: null, ...row, status: 'pending', reviewed_at: null, review_notes: null, user_id: null, org_id: null,
        created_at: new Date('2026-12-01T09:00:00Z'),
      };
      m.rows.push(stored);
      return stored;
    },
    findById: async (id: string) => m.rows.find((row) => row.id === id) ?? null,
    findPendingByFingerprint: async (fingerprint: string) =>
      m.rows.find((row) => row.fingerprint === fingerprint && row.status === 'pending') ?? null,
    listPending: async () => m.rows.filter((row) => row.status === 'pending'),
  }),
}));

import { AuthAccessRequestsController } from './auth.access-requests.controller.js';

const WORDS = 'the private words';
const SSH_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const NOSTR_KEY = 'f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9';

const logged: unknown[] = [];
const log = (...args: unknown[]) => { logged.push(args); };
const logger: LoggerService = { log, error: log, warn: log, debug: log, verbose: log };

@Module({ controllers: [AuthAccessRequestsController], providers: [{ provide: 'DB', useValue: () => [] }] })
class TestModule {}

let app: NestFastifyApplication;
beforeAll(async () => {
  app = await NestFactory.create<NestFastifyApplication>(TestModule, new FastifyAdapter(), { logger });
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});
afterAll(() => app.close());
beforeEach(() => { m.rows.length = 0; logged.length = 0; });

const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
  const response = await app.inject({ method, url, payload });
  return { status: response.statusCode, body: response.json() };
};
const ask = (body: object = {}) =>
  call('POST', '/auth/request-access', { provider: 'github_ssh', public_key: SSH_KEY, desired_org_name: 'Acme', ...body });

describe('public access requests', () => {
  it('answers with the id and status only, the same request for the same key, and shows an admin the rest', async () => {
    const first = await ask({ public_key: `${SSH_KEY} ${WORDS}`, desired_org_name: WORDS, email: 'words@acme.example', desired_org_slug: 'acme' });
    const { id } = m.rows[0];
    const pending = { id, status: 'pending' };
    expect(first).toEqual({ status: 201, body: pending });
    expect((await ask({ desired_org_name: 'Someone else' })).body).toEqual(pending);
    expect((await call('GET', `/auth/request-access/${id}`)).body).toEqual(pending);
    expect(m.rows).toHaveLength(1);

    const { body } = await call('GET', '/admin/access-requests');
    expect(body.data).toEqual([expect.objectContaining({ id, desired_org_name: WORDS, email: 'words@acme.example', desired_org_slug: 'acme' })]);
    // The comment of an SSH key is free text, and no part of the key.
    expect(m.rows[0].public_key).toBe(SSH_KEY);
    expect(JSON.stringify(logged)).toContain(String(id));
    expect(JSON.stringify(logged)).not.toContain('words');
  });

  it('names the org once a request is approved, for `eve auth request-access --wait`', async () => {
    await ask({ desired_org_name: WORDS });
    Object.assign(m.rows[0], { status: 'approved', org_id: 'org_acme', user_id: 'user_alice', review_notes: WORDS });
    expect((await call('GET', `/auth/request-access/${m.rows[0].id}`)).body).toEqual({ id: m.rows[0].id, status: 'approved', org_id: 'org_acme' });
    Object.assign(m.rows[0], { status: 'rejected' });
    expect((await call('GET', `/auth/request-access/${m.rows[0].id}`)).body).toEqual({ id: m.rows[0].id, status: 'rejected' });
  });

  it.each([
    ['words for an SSH key', { public_key: WORDS }],
    ['words for the body of an SSH key', { public_key: 'ssh-ed25519 dGhlIHByaXZhdGUgd29yZHM=' }],
    ['an SSH key of another type than it says', { public_key: SSH_KEY.replace('ssh-ed25519', 'ssh-rsa') }],
    ['two SSH keys', { public_key: `${SSH_KEY}\n${SSH_KEY}` }],
    ['options before an SSH key', { public_key: `command="${WORDS}" ${SSH_KEY}` }],
    ['words for a Nostr key', { provider: 'nostr', public_key: WORDS }],
    ['64 hex digits that are no Nostr key', { provider: 'nostr', public_key: 'f'.repeat(64) }],
    ['another provider', { provider: WORDS }],
    ['a name over 100 characters', { desired_org_name: 'a'.repeat(101) }],
    ['an empty name', { desired_org_name: '  ' }],
    ['a name with a line break', { desired_org_name: 'Acme\nApproved' }],
    ['a name with a terminal escape', { desired_org_name: 'Acme\u001b[2J' }],
    ['a name that is not text', { desired_org_name: { words: WORDS } }],
    ['an email that is none', { email: WORDS }],
    ['an email over 254 characters', { email: `${'a'.repeat(250)}@acme.example` }],
    ['a slug that is none', { desired_org_slug: WORDS }],
  ])('refuses %s, and keeps none of it', async (_what, body) => {
    expect((await ask(body)).status).toBe(400);
    expect(m.rows).toEqual([]);
    expect(logged).toEqual([]);
  });

  it('takes a Nostr key in either case as one key, and leaves out what the caller leaves out', async () => {
    const { body } = await ask({ provider: 'nostr', public_key: NOSTR_KEY.toUpperCase(), email: null, desired_org_name: ' Café Łódź ' });
    expect((await ask({ provider: 'nostr', public_key: NOSTR_KEY })).body).toEqual(body);
    expect(m.rows).toEqual([expect.objectContaining({ public_key: NOSTR_KEY, fingerprint: NOSTR_KEY, email: null, desired_org_name: 'Café Łódź' })]);
  });
});
