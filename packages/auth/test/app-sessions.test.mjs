// eveAppSessions(): app-user links, the sign-in callback and sessions, against
// a stubbed Eve API.
//
// Runs on the built package: `pnpm --filter @eve-horizon/auth test`.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EveAppSessionError, eveAppSessions } from '../dist/index.js';

const API = 'https://api.eve.test';
const SSO = 'https://sso.eve.test';
const SESSION = 'S'.repeat(43);
const CODE = 'C'.repeat(43);
const USER = { kind: 'app_user', id: 'apu_1', email: 'ada@example.com' };
const inAnHour = () => new Date(Date.now() + 3600_000).toISOString();

let calls;
let replies;
let realFetch;
let savedEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
  Object.assign(process.env, {
    EVE_API_URL: `${API}/`,
    EVE_SSO_URL: SSO,
    EVE_PROJECT_ID: 'proj_shop',
    EVE_ENV_NAME: 'production',
    EVE_SERVICE_TOKEN: 'service-token',
  });
  calls = [];
  replies = {};
  realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    calls.push({ path, headers: Object.fromEntries(new Headers(init.headers).entries()), body: JSON.parse(init.body) });
    const reply = replies[path];
    if (!reply) return Response.json({ message: 'unexpected' }, { status: 500 });
    return typeof reply === 'function' ? reply() : Response.json(reply);
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  process.env = savedEnv;
});

const BASE = '/projects/proj_shop/envs/production';

describe('link', () => {
  it("asks Eve with the service token, for this environment, and returns the link", async () => {
    replies[`${BASE}/app-users/links`] = { link: `${SSO}/m/x`, expires_at: 'e', known: false, app_user_id: null };
    const result = await eveAppSessions().link({ email: 'ada@example.com', origin: 'https://shop.example.com', state: '{"plan":"pro"}' });
    assert.deepEqual(result, { link: `${SSO}/m/x`, expiresAt: 'e', known: false, appUserId: null });
    assert.equal(calls[0].headers.authorization, 'Bearer service-token');
    assert.deepEqual(calls[0].body, { email: 'ada@example.com', origin: 'https://shop.example.com', create: true, state: '{"plan":"pro"}' });
  });

  it('passes on a refusal with its status and Retry-After', async () => {
    replies[`${BASE}/app-users/links`] = () => Response.json({ message: 'Too many sign-in links' }, { status: 429, headers: { 'Retry-After': '120' } });
    await assert.rejects(eveAppSessions().link({ email: 'a@b.co', origin: 'https://shop.example.com' }), (error) => {
      assert.ok(error instanceof EveAppSessionError);
      assert.equal(error.status, 429);
      assert.equal(error.retryAfter, 120);
      assert.equal(error.message, 'Too many sign-in links');
      return true;
    });
  });

  it('names what is missing from the environment', async () => {
    delete process.env.EVE_SERVICE_TOKEN;
    await assert.rejects(eveAppSessions().link({ email: 'a@b.co', origin: 'https://x' }), /EVE_SERVICE_TOKEN/);
  });
});

describe('callback', () => {
  const exchange = () => ({ session: SESSION, expires_at: inAnHour(), app_user: USER, state: 'opaque' });

  it("exchanges the code from Eve's sign-in page for a __Host- session cookie", async () => {
    replies[`${BASE}/app-sessions`] = exchange();
    const result = await eveAppSessions().callback({ method: 'POST', origin: SSO, body: `eve_code=${CODE}` });
    assert.deepEqual(calls[0].body, { code: CODE });
    assert.deepEqual(result.user, USER);
    assert.equal(result.state, 'opaque');
    assert.match(result.setCookie, new RegExp(`^__Host-eve_app_session=${SESSION}; Path=/; Max-Age=(359\\d|3600); HttpOnly; SameSite=Lax; Secure$`));
  });

  it('takes parsed fields and URLSearchParams too', async () => {
    replies[`${BASE}/app-sessions`] = exchange();
    await eveAppSessions().callback({ method: 'post', origin: SSO, body: { eve_code: CODE } });
    await eveAppSessions().callback({ method: 'POST', origin: SSO, body: new URLSearchParams({ eve_code: CODE }) });
    assert.equal(calls.length, 2);
  });

  it('refuses a GET, another origin, no origin and a bad code without asking Eve', async () => {
    const sessions = eveAppSessions();
    const cases = [
      [{ method: 'GET', origin: SSO, body: `eve_code=${CODE}` }, 405],
      [{ method: 'POST', origin: 'https://evil.example', body: `eve_code=${CODE}` }, 403],
      [{ method: 'POST', origin: undefined, body: `eve_code=${CODE}` }, 403],
      [{ method: 'POST', origin: 'null', body: `eve_code=${CODE}` }, 403],
      [{ method: 'POST', origin: `${SSO}/`, body: `eve_code=${CODE}` }, 403],
      [{ method: 'POST', origin: SSO, body: '' }, 400],
      [{ method: 'POST', origin: SSO, body: 'eve_code=bad%20code%20here!!' }, 400],
    ];
    for (const [request, status] of cases) {
      await assert.rejects(sessions.callback(request), (error) => error.status === status, JSON.stringify(request));
    }
    assert.equal(calls.length, 0);
  });

  it('passes on a used or expired code as 401', async () => {
    replies[`${BASE}/app-sessions`] = () => Response.json({ message: 'Invalid or expired code' }, { status: 401 });
    await assert.rejects(eveAppSessions().callback({ method: 'POST', origin: SSO, body: `eve_code=${CODE}` }), (error) => error.status === 401);
  });

  it('drops the prefix and Secure only against a local http SSO', async () => {
    process.env.EVE_SSO_URL = 'http://sso.eve.lvh.me';
    replies[`${BASE}/app-sessions`] = exchange();
    const result = await eveAppSessions().callback({ method: 'POST', origin: 'http://sso.eve.lvh.me', body: `eve_code=${CODE}` });
    assert.match(result.setCookie, /^eve_app_session=S+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/);
  });
});

describe('current and end', () => {
  const cookie = `theme=dark; __Host-eve_app_session=${SESSION}; other=1`;

  it('resolves the cookie to the app user and renews the cookie', async () => {
    replies[`${BASE}/app-sessions/resolve`] = { expires_at: inAnHour(), app_user: USER };
    const session = await eveAppSessions().current(cookie);
    assert.deepEqual(calls[0].body, { session: SESSION });
    assert.deepEqual(session.user, USER);
    assert.match(session.setCookie, /^__Host-eve_app_session=S+; Path=\/; Max-Age=\d+;/);
  });

  it('is null with no cookie, a malformed cookie, an ended session or app users off', async () => {
    const sessions = eveAppSessions();
    assert.equal(await sessions.current(undefined), null);
    assert.equal(await sessions.current('eve_app_session=' + SESSION), null);
    assert.equal(await sessions.current('__Host-eve_app_session=not a session'), null);
    assert.equal(calls.length, 0);
    for (const status of [401, 404]) {
      replies[`${BASE}/app-sessions/resolve`] = () => Response.json({ message: 'x' }, { status });
      assert.equal(await sessions.current(cookie), null);
    }
  });

  it('throws when Eve fails, so an outage never looks like signed out', async () => {
    replies[`${BASE}/app-sessions/resolve`] = () => Response.json({ message: 'boom' }, { status: 503 });
    await assert.rejects(eveAppSessions().current(cookie), (error) => error.status === 503);
  });

  it('ends the session and clears the cookie, signed in or not', async () => {
    replies[`${BASE}/app-sessions/end`] = { ended: true };
    const { setCookie } = await eveAppSessions().end(cookie);
    assert.deepEqual(calls[0].body, { session: SESSION });
    assert.equal(setCookie, '__Host-eve_app_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure');
    assert.equal((await eveAppSessions().end(undefined)).setCookie, setCookie);
    assert.equal(calls.length, 1);
  });
});
