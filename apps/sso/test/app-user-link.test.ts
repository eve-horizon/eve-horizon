import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_URL, SSO_ORIGIN, cookieLine, form, loadSso, send, stubUpstream } from './helpers.js';

/**
 * An app user's sign-in link (`/m/mlw_<id>.<secret>`): the same scanner-safe
 * page, but its POST never touches GoTrue or sets an SSO session. It hands a
 * one-time code to the app's callback in a form POST whose page keeps the
 * SSO origin on the request. See docs/plans/app-users-plan.md.
 */

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const LINK = `mlw_0123456789abcdefghjkmnpqrs.${'A'.repeat(43)}`;
const CALLBACK = 'https://shop.example.com/auth/eve/callback';
const stateFrom = (cookies: string[]) => cookieLine(cookies, '__Host-eve_sso_state')?.split(';')[0];

function upstream(confirm: () => Response = () => Response.json({ status: 'ok', project_id: 'proj_1', callback_url: CALLBACK, code: 'C0DE-'.padEnd(43, 'x') })) {
  return stubUpstream({
    [`GET ${API_URL}/auth/app-context`]: () => Response.json({ project_id: 'proj_1', org_id: 'org_1', branding: { app_name: 'Shop' }, auth: null }),
    [`POST ${API_URL}/internal/app-users/links/inspect`]: () =>
      Response.json({ found: true, kind: 'app_user', project_id: 'proj_1', env_name: 'production', email: 'ada@example.com', destination_host: 'shop.example.com', expires_at: '2099-01-01', expired: false, consumed: false, get_count: 1 }),
    [`POST ${API_URL}/internal/app-users/links/confirm`]: confirm,
  });
}

describe("an app user's sign-in link", () => {
  it('shows one button, the whole address and the destination, and consumes nothing', async () => {
    const app = await loadSso();
    const { calls } = upstream();
    const page = await send(app, { path: `/m/${LINK}` });
    expect(page.status).toBe(200);
    expect(page.text).toContain('ada@example.com');
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(page.headers['x-frame-options']).toBe('DENY');
    // A script under the page's nonce holds the button until the page is in front.
    const nonce = /script-src 'nonce-([^']+)'/.exec(String(page.headers['content-security-policy']))?.[1];
    expect(nonce).toBeTruthy();
    // The nonce is base64, so it can hold + and /: match it as text, not as a pattern.
    const literal = String(nonce).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    expect(page.text).toMatch(new RegExp(`id="confirm"[^]*<script nonce="${literal}">[^]*button\\.disabled = true`));
    expect(page.text).toContain('shop.example.com');
    expect(page.text).toContain(`action="/m/${LINK}"`);
    expect(calls.some((call) => call.url.endsWith('/links/confirm'))).toBe(false);
    expect(calls.some((call) => call.url.includes('magic-link-wrap'))).toBe(false);
  });

  it('HEAD consumes nothing either', async () => {
    const app = await loadSso();
    const { calls } = upstream();
    const head = await send(app, { method: 'HEAD', path: `/m/${LINK}` });
    expect(head.status).toBe(200);
    expect(calls.some((call) => call.url.endsWith('/links/confirm'))).toBe(false);
  });

  it("the button's POST hands the code to the callback in a form, with no session cookie and no GoTrue call", async () => {
    const app = await loadSso();
    const { calls } = upstream();
    const page = await send(app, { path: `/m/${LINK}` });
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.text)?.[1];
    const res = await send(app, {
      method: 'POST',
      path: `/m/${LINK}`,
      headers: { origin: SSO_ORIGIN, 'content-type': 'application/x-www-form-urlencoded', cookie: stateFrom(page.cookies)! },
      body: form({ csrf: csrf! }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.location).toBeUndefined();
    expect(res.text).toContain(`action="${CALLBACK}"`);
    expect(res.text).toMatch(/name="eve_code" value="C0DE-x+"/);
    expect(res.text).toMatch(/<script nonce="[^"]+">document.getElementById\('handoff'\).submit\(\);<\/script>/);
    expect(String(res.headers['referrer-policy'])).toBe('strict-origin');
    expect(res.text).toContain('<meta name="referrer" content="strict-origin">');
    expect(cookieLine(res.cookies, '__Host-eve_sso_rt')).toBeUndefined();
    expect(calls.some((call) => call.url.includes('/auth/exchange') || call.url.includes('gotrue'))).toBe(false);
  });

  it('refuses a POST from another origin or without this browser\'s form', async () => {
    const app = await loadSso();
    const { calls } = upstream();
    const foreign = await send(app, {
      method: 'POST',
      path: `/m/${LINK}`,
      headers: { origin: 'https://attacker.example', 'content-type': 'application/x-www-form-urlencoded' },
      body: form({ csrf: 'x' }),
    });
    expect(foreign.status).toBe(403);
    const noForm = await send(app, {
      method: 'POST',
      path: `/m/${LINK}`,
      headers: { origin: SSO_ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
      body: form({ csrf: 'x' }),
    });
    expect(noForm.status).toBe(303);
    expect(calls.some((call) => call.url.endsWith('/links/confirm'))).toBe(false);
  });

  it('says so when the app takes no new sign-ups', async () => {
    const app = await loadSso();
    upstream(() => Response.json({ status: 'full' }));
    const page = await send(app, { path: `/m/${LINK}` });
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.text)?.[1];
    const res = await send(app, {
      method: 'POST',
      path: `/m/${LINK}`,
      headers: { origin: SSO_ORIGIN, 'content-type': 'application/x-www-form-urlencoded', cookie: stateFrom(page.cookies)! },
      body: form({ csrf: csrf! }),
    });
    expect(res.status).toBe(410);
    expect(res.text).toContain('not taking new sign-ups');
    expect(res.text).not.toContain('eve_code');
  });
});
