/**
 * App users end to end against a running API: a service mints a sign-in
 * link, the SSO's confirmation (called here as the SSO would) hands back a
 * one-time code, the service exchanges it for an opaque session, resolves
 * it, ends it; removal ends every session at once. Also the walls: other
 * environments, other origins, job and user tokens, limits, and that no
 * platform identity is ever created. See docs/plans/app-users-plan.md.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, environmentQueries, type Db } from '@eve/db';
import { generateCustomDomainId, generateReleaseId } from '@eve/shared';

const apiUrl = process.env.EVE_API_URL || 'http://localhost:4701';
const internalToken = process.env.EVE_INTERNAL_API_KEY || 'test-internal-key';
const databaseUrl = process.env.DATABASE_URL;

const suffix = Math.random().toString(36).slice(2, 8);
const appHost = `shop-${suffix}.example.test`;
const appOrigin = `https://${appHost}`;
const otherHost = `other-${suffix}.example.test`;

const MANIFEST = `
x-eve:
  auth:
    app_users:
      enabled: true
      callback_path: /auth/eve/callback
      max: 3
services:
  api:
    image: test/api:latest
    ports: [8080]
    x-eve:
      permissions: [app_users:write]
`;

async function api<T = any>(path: string, init: RequestInit & { token?: string } = {}): Promise<{ status: number; body: T; headers: Headers }> {
  const headers = new Headers(init.headers ?? {});
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  if (init.token !== undefined) headers.set('Authorization', init.token ? `Bearer ${init.token}` : '');
  const response = await fetch(`${apiUrl}${path}`, { ...init, headers });
  const text = await response.text();
  let body: any = text;
  try { body = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  return { status: response.status, body, headers: response.headers };
}

function internal<T = any>(path: string, body: unknown) {
  return api<T>(path, { method: 'POST', body: JSON.stringify(body), headers: { 'x-eve-internal-token': internalToken }, token: '' });
}

const describeWithDb = databaseUrl ? describe : describe.skip;

describeWithDb('app users', () => {
  let db: Db;
  let orgId: string;
  let projectId: string;
  let prodToken: string;
  let stagingToken: string;
  let jobLikeServiceToken: string;

  async function mintServiceToken(envName: string, permissions: string[]): Promise<string> {
    const minted = await internal<{ access_token: string }>('/internal/auth/mint-service-token', {
      project_id: projectId, org_id: orgId, env_name: envName, service_name: 'api', permissions,
    });
    expect(minted.status).toBe(200);
    return minted.body.access_token;
  }

  function linkFor(token: string, body: Record<string, unknown>, envName = 'production') {
    return api(`/projects/${projectId}/envs/${envName}/app-users/links`, { method: 'POST', token, body: JSON.stringify(body) });
  }

  /** What the SSO does when the person presses the confirmation button. */
  async function confirm(link: string) {
    const token = new URL(link).pathname.replace(/^\/m\//, '');
    return internal<{ status: string; callback_url?: string; code?: string; project_id?: string }>('/internal/app-users/links/confirm', { link_token: token });
  }

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    const org = await api('/orgs/ensure', { method: 'POST', body: JSON.stringify({ name: `AppUsers ${suffix}` }) });
    expect(org.status).toBeLessThan(300);
    orgId = org.body.id;
    const project = await api('/projects/ensure', {
      method: 'POST',
      body: JSON.stringify({ org_id: orgId, name: `Shop ${suffix}`, slug: `shop${suffix.slice(0, 4)}`, repo_url: 'https://github.com/test/repo', branch: 'main' }),
    });
    expect(project.status).toBeLessThan(300);
    projectId = project.body.id;

    for (const name of ['production', 'staging']) {
      const env = await api(`/projects/${projectId}/envs`, { method: 'POST', body: JSON.stringify({ name, type: 'persistent' }) });
      expect(env.status).toBeLessThan(300);
    }
    const synced = await api(`/projects/${projectId}/manifest`, { method: 'POST', body: JSON.stringify({ yaml: MANIFEST }) });
    expect(synced.status).toBeLessThan(300);

    // A release of this manifest in both environments (deploys need a
    // cluster), and a verified custom domain on production only.
    const envs = await db<Array<{ id: string; name: string }>>`SELECT id, name FROM environments WHERE project_id = ${projectId}`;
    for (const env of envs) {
      const releaseId = generateReleaseId();
      await db`
        INSERT INTO releases (id, project_id, git_sha, manifest_hash)
        VALUES (${releaseId}, ${projectId}, ${'a'.repeat(40)}, ${synced.body.manifest_hash})
      `;
      await db`UPDATE environments SET current_release_id = ${releaseId} WHERE id = ${env.id}`;
    }
    const production = envs.find((env) => env.name === 'production')!;
    const staging = envs.find((env) => env.name === 'staging')!;
    await db`
      INSERT INTO custom_domains (id, hostname, project_id, environment_id, service_name, status)
      VALUES (${generateCustomDomainId()}, ${appHost}, ${projectId}, ${production.id}, 'api', 'active'),
             (${generateCustomDomainId()}, ${otherHost}, ${projectId}, ${staging.id}, 'api', 'active')
    `;

    prodToken = await mintServiceToken('production', ['app_users:write']);
    stagingToken = await mintServiceToken('staging', ['app_users:write']);
    jobLikeServiceToken = await mintServiceToken('production', ['projects:read']);
  });

  afterAll(async () => {
    await db?.end();
  });

  it('mints a link only for an origin of its own environment, at the manifest path', async () => {
    const elsewhere = await linkFor(prodToken, { email: `ada-${suffix}@example.com`, origin: `https://${otherHost}` });
    expect(elsewhere.status).toBe(400);
    const foreign = await linkFor(prodToken, { email: `ada-${suffix}@example.com`, origin: 'https://attacker.example.test' });
    expect(foreign.status).toBe(400);
    const withPath = await linkFor(prodToken, { email: `ada-${suffix}@example.com`, origin: `${appOrigin}/steal` });
    expect(withPath.status).toBe(400);
  });

  it('signs a new person in without any platform identity, and the code goes only to the callback (E1, E2, E4)', async () => {
    const email = `Ada-${suffix}@Example.com`;
    const minted = await linkFor(prodToken, { email, origin: appOrigin, state: 'sealed-answers' });
    expect(minted.status).toBe(200);
    expect(minted.body.known).toBe(false);
    expect(minted.body.app_user_id).toBeNull();
    expect(minted.body.link).toMatch(/\/m\/mlw_[0-9a-z]{26}\.[A-Za-z0-9_-]{43}$/);

    // Nothing is enrolled until the click.
    const before = await db`SELECT 1 FROM app_users WHERE project_id = ${projectId} AND lower(email) = lower(${email})`;
    expect(before.length).toBe(0);

    const token = new URL(minted.body.link).pathname.slice(3);
    const inspected = await internal('/internal/app-users/links/inspect', { link_token: token });
    expect(inspected.body).toMatchObject({ found: true, kind: 'app_user', env_name: 'production', email: expect.stringMatching(/^A[^*]+@Example\.com$/), destination_host: appHost });
    const wrongSecret = await internal('/internal/app-users/links/inspect', { link_token: `${token.split('.')[0]}.${'x'.repeat(43)}` });
    expect(wrongSecret.body).toEqual({ found: false });

    const confirmed = await confirm(minted.body.link);
    expect(confirmed.body.status).toBe('ok');
    expect(confirmed.body.callback_url).toBe(`${appOrigin}/auth/eve/callback`);

    // Another environment's service cannot redeem it, and does not burn it.
    const crossEnv = await api(`/projects/${projectId}/envs/staging/app-sessions`, { method: 'POST', token: stagingToken, body: JSON.stringify({ code: confirmed.body.code }) });
    expect(crossEnv.status).toBe(401);

    const exchanged = await api(`/projects/${projectId}/envs/production/app-sessions`, { method: 'POST', token: prodToken, body: JSON.stringify({ code: confirmed.body.code }) });
    expect(exchanged.status).toBe(200);
    expect(exchanged.body.state).toBe('sealed-answers');
    expect(exchanged.body.app_user).toMatchObject({ kind: 'app_user', email });
    expect(exchanged.body).not.toHaveProperty('access_token');

    const again = await api(`/projects/${projectId}/envs/production/app-sessions`, { method: 'POST', token: prodToken, body: JSON.stringify({ code: confirmed.body.code }) });
    expect(again.status).toBe(401);

    // No users row, membership or invite: an app user is not a platform identity.
    const users = await db`SELECT 1 FROM users WHERE lower(email) = lower(${email})`;
    expect(users.length).toBe(0);
    const invites = await db`SELECT 1 FROM org_invites WHERE lower(identity_hint) = lower(${email})`;
    expect(invites.length).toBe(0);

    // The session is no bearer anywhere on the platform.
    for (const path of ['/auth/me', `/projects/${projectId}`, '/orgs']) {
      const refused = await api(path, { token: exchanged.body.session });
      expect(refused.status).toBe(401);
    }

    const resolved = await api(`/projects/${projectId}/envs/production/app-sessions/resolve`, { method: 'POST', token: prodToken, body: JSON.stringify({ session: exchanged.body.session }) });
    expect(resolved.status).toBe(200);
    expect(resolved.body.app_user.id).toBe(exchanged.body.app_user.id);

    const otherEnv = await api(`/projects/${projectId}/envs/staging/app-sessions/resolve`, { method: 'POST', token: stagingToken, body: JSON.stringify({ session: exchanged.body.session }) });
    expect(otherEnv.status).toBe(401);

    const ended = await api(`/projects/${projectId}/envs/production/app-sessions/end`, { method: 'POST', token: prodToken, body: JSON.stringify({ session: exchanged.body.session }) });
    expect(ended.body).toEqual({ ended: true });
    const afterEnd = await api(`/projects/${projectId}/envs/production/app-sessions/resolve`, { method: 'POST', token: prodToken, body: JSON.stringify({ session: exchanged.body.session }) });
    expect(afterEnd.status).toBe(401);
  });

  it('gives a known address a fresh link; a used link no longer works (E5)', async () => {
    const email = `ada-${suffix}@example.com`;
    const minted = await linkFor(prodToken, { email, origin: appOrigin });
    expect(minted.status).toBe(200);
    expect(minted.body.known).toBe(true);
    expect(minted.body.app_user_id).toMatch(/^apu_/);
    const first = await confirm(minted.body.link);
    expect(first.body.status).toBe('ok');
    const second = await confirm(minted.body.link);
    expect(second.body.status).toBe('already_consumed');
  });

  it('refuses create: false for an unknown address and writes nothing (E6)', async () => {
    const email = `nobody-${suffix}@example.com`;
    const refused = await linkFor(prodToken, { email, origin: appOrigin, create: false });
    expect(refused.status).toBe(404);
    const wraps = await db`SELECT 1 FROM magic_link_wraps WHERE kind = 'app_user' AND lower(app_email) = lower(${email})`;
    expect(wraps.length).toBe(0);
  });

  it('removal ends every session at once (E8, W6)', async () => {
    const email = `grace-${suffix}@example.com`;
    // A link minted before the address first enrols carries no app user id.
    const early = await linkFor(prodToken, { email, origin: appOrigin });
    const minted = await linkFor(prodToken, { email, origin: appOrigin });
    const confirmed = await confirm(minted.body.link);
    const exchanged = await api(`/projects/${projectId}/envs/production/app-sessions`, { method: 'POST', token: prodToken, body: JSON.stringify({ code: confirmed.body.code }) });
    expect(exchanged.status).toBe(200);

    const pending = await linkFor(prodToken, { email, origin: appOrigin });
    const listed = await api(`/projects/${projectId}/envs/production/app-users?email=${encodeURIComponent(email)}`, { token: prodToken });
    expect(listed.body.pagination.total).toBe(1);

    const removed = await api(`/projects/${projectId}/envs/production/app-users/${exchanged.body.app_user.id}`, { method: 'DELETE', token: prodToken });
    expect(removed.status).toBe(200);
    const resolved = await api(`/projects/${projectId}/envs/production/app-sessions/resolve`, { method: 'POST', token: prodToken, body: JSON.stringify({ session: exchanged.body.session }) });
    expect(resolved.status).toBe(401);
    // Every pending link for the address went with it, so none re-enrols it.
    expect((await confirm(pending.body.link)).body.status).toBe('unknown');
    expect((await confirm(early.body.link)).body.status).toBe('unknown');
  });

  it('checks the callback again at confirmation', async () => {
    const minted = await linkFor(prodToken, { email: `moved-${suffix}@example.com`, origin: appOrigin });
    expect(minted.status).toBe(200);
    const moved = await api(`/projects/${projectId}/manifest`, { method: 'POST', body: JSON.stringify({ yaml: MANIFEST.replace('/auth/eve/callback', '/auth/eve/landing') }) });
    expect(moved.status).toBeLessThan(300);
    try {
      expect((await confirm(minted.body.link)).body.status).toBe('expired');
    } finally {
      const restored = await api(`/projects/${projectId}/manifest`, { method: 'POST', body: JSON.stringify({ yaml: MANIFEST }) });
      expect(restored.status).toBeLessThan(300);
    }
  });

  it('holds the max per environment at confirmation', async () => {
    // Ada is one app user; Grace was removed. Fill to the max of 3.
    for (const name of ['b', 'c']) {
      const minted = await linkFor(prodToken, { email: `${name}-${suffix}@example.com`, origin: appOrigin });
      expect((await confirm(minted.body.link)).body.status).toBe('ok');
    }
    const overflow = await linkFor(prodToken, { email: `d-${suffix}@example.com`, origin: appOrigin });
    expect(overflow.status).toBe(200);
    expect((await confirm(overflow.body.link)).body.status).toBe('full');
  });

  it('limits links per address (429 with Retry-After)', async () => {
    const email = `limit-${suffix}@example.com`;
    for (let i = 0; i < 5; i += 1) {
      expect((await linkFor(prodToken, { email, origin: appOrigin })).status).toBe(200);
    }
    const limited = await linkFor(prodToken, { email, origin: appOrigin });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('keeps preview and production apart, and refuses other callers (W2, W4)', async () => {
    const stagingList = await api(`/projects/${projectId}/envs/staging/app-users`, { token: stagingToken });
    expect(stagingList.status).toBe(200);
    expect(stagingList.body.pagination.total).toBe(0);

    const crossList = await api(`/projects/${projectId}/envs/production/app-users`, { token: stagingToken });
    expect(crossList.status).toBe(403);

    const noPermission = await linkFor(jobLikeServiceToken, { email: `x-${suffix}@example.com`, origin: appOrigin });
    expect(noPermission.status).toBe(403);

    // A system admin may list, but never mint links or hold sessions.
    const adminList = await api(`/projects/${projectId}/envs/production/app-users`);
    expect(adminList.status).toBe(200);
    const adminLink = await api(`/projects/${projectId}/envs/production/app-users/links`, { method: 'POST', body: JSON.stringify({ email: `x-${suffix}@example.com`, origin: appOrigin }) });
    expect(adminLink.status).toBe(403);
  });

  it("lets this org's admins manage app users, and nobody else", async () => {
    const otherOrg = await api('/orgs', { method: 'POST', body: JSON.stringify({ name: `Other ${suffix}` }) });
    expect(otherOrg.status).toBeLessThan(300);
    const mint = async (org: string, role: string) => {
      const res = await api<{ access_token: string }>('/auth/mint', { method: 'POST', body: JSON.stringify({ email: `${role}-${org}-${suffix}@example.com`, org_id: org, role }) });
      expect(res.status).toBeLessThan(300);
      return res.body.access_token;
    };
    const list = `/projects/${projectId}/envs/production/app-users`;

    expect((await api(list, { token: await mint(orgId, 'admin') })).status).toBe(200);
    expect((await api(list, { token: await mint(orgId, 'member') })).status).toBe(403);
    expect((await api(list, { token: await mint(otherOrg.body.id, 'admin') })).status).toBe(403);
  });

  it('keeps creating orgs for system admins, whatever a role or scope says (L1)', async () => {
    const res = await api<{ access_token: string }>('/auth/mint', { method: 'POST', body: JSON.stringify({ email: `owner-${suffix}@example.com`, org_id: orgId, role: 'admin' }) });
    const admin = res.body.access_token;
    expect((await api('/orgs', { method: 'POST', token: admin, body: JSON.stringify({ name: `Mine ${suffix}`, org_id: orgId }) })).status).toBe(403);
    expect((await api('/orgs/ensure', { method: 'POST', token: admin, body: JSON.stringify({ name: `Mine ${suffix}` }) })).status).toBe(403);
    const role = await api(`/orgs/${orgId}/access/roles`, { method: 'POST', token: admin, body: JSON.stringify({ name: `creator_${suffix}`, scope: 'org', permissions: ['orgs:create'] }) });
    expect(role.status).toBe(403);
  });

  it('records events with the app user id and never the address (E11)', async () => {
    const rows = await db<Array<{ type: string; payload_json: Record<string, unknown> }>>`
      SELECT type, payload_json FROM events WHERE project_id = ${projectId} AND type LIKE 'auth.app_user.%'
    `;
    const types = new Set(rows.map((row) => row.type));
    for (const type of ['auth.app_user.link_minted', 'auth.app_user.enrolled', 'auth.app_user.signed_in', 'auth.app_user.signed_out', 'auth.app_user.removed']) {
      expect(types.has(type)).toBe(true);
    }
    expect(JSON.stringify(rows)).not.toMatch(/example\.com|sha256:/i);
  });

  it('deleting an environment takes its app users and pending links with it, on any path', async () => {
    const created = await api(`/projects/${projectId}/envs`, { method: 'POST', body: JSON.stringify({ name: 'doomed', type: 'persistent' }) });
    expect(created.status).toBeLessThan(300);
    const [env] = await db<Array<{ id: string }>>`SELECT id FROM environments WHERE project_id = ${projectId} AND name = 'doomed'`;
    const releaseId = generateReleaseId();
    await db`
      INSERT INTO releases (id, project_id, git_sha, manifest_hash)
      SELECT ${releaseId}, ${projectId}, ${'b'.repeat(40)}, manifest_hash FROM releases WHERE project_id = ${projectId} LIMIT 1
    `;
    await db`UPDATE environments SET current_release_id = ${releaseId} WHERE id = ${env.id}`;
    const doomedHost = `doomed-${suffix}.example.test`;
    await db`
      INSERT INTO custom_domains (id, hostname, project_id, environment_id, service_name, status)
      VALUES (${generateCustomDomainId()}, ${doomedHost}, ${projectId}, ${env.id}, 'api', 'active')
    `;
    const token = await mintServiceToken('doomed', ['app_users:write']);
    const enrolled = await linkFor(token, { email: `doomed-${suffix}@example.com`, origin: `https://${doomedHost}` }, 'doomed');
    const code = (await confirm(enrolled.body.link)).body.code;
    expect((await api(`/projects/${projectId}/envs/doomed/app-sessions`, { method: 'POST', token, body: JSON.stringify({ code }) })).status).toBe(200);
    const pending = await linkFor(token, { email: `later-${suffix}@example.com`, origin: `https://${doomedHost}` }, 'doomed');
    expect(pending.status).toBe(200);

    // The query every path uses (API, worker, org deletion).
    expect(await environmentQueries(db).delete(env.id)).toBe(true);
    const [left] = await db<Array<{ users: number; links: number }>>`
      SELECT (SELECT count(*)::int FROM app_users WHERE project_id = ${projectId} AND env_name = 'doomed') AS users,
             (SELECT count(*)::int FROM magic_link_wraps WHERE kind = 'app_user' AND project_id = ${projectId} AND env_name = 'doomed') AS links
    `;
    expect(left).toEqual({ users: 0, links: 0 });
  });

  it('answers 404 everywhere when app users are off (E10)', async () => {
    const off = MANIFEST.replace('enabled: true', 'enabled: false');
    const synced = await api(`/projects/${projectId}/manifest`, { method: 'POST', body: JSON.stringify({ yaml: off }) });
    expect(synced.status).toBeLessThan(300);
    const refused = await linkFor(prodToken, { email: `ada-${suffix}@example.com`, origin: appOrigin });
    expect(refused.status).toBe(404);
    const listed = await api(`/projects/${projectId}/envs/production/app-users`, { token: prodToken });
    expect(listed.status).toBe(404);
  });
});
