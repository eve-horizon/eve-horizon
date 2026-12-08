import express from 'express';
import type { Express } from 'express';
import { currentFlowNonce, startSignInFlow } from '../cookies.js';
import { fetchAppContext, internalApiPost } from '../gotrue-client.js';
import { cspNonce } from '../csp.js';
import { isAllowedRedirect, isAppUserLinkToken, isValidWrapToken, signWrapCsrf, verifyWrapCsrf } from '../security.js';
import { ssoOrigin } from '../urls.js';
import type { AppUserLinkConfirmResponse, AppUserLinkInspectResponse, WrapConsumeResponse, WrapInspectResponse } from '../types.js';
import { renderAppUserHandoffHtml } from '../views/app-user-handoff.js';
import { renderInterstitialHtml } from '../views/interstitial.js';
import { wrapExpiredHtml } from '../views/wrap-expired.js';

// ---------------------------------------------------------------------------
// Magic-link confirmation interstitial (HEAD/GET/POST /m/:wrap)
//
// Eve-rendered magic-link and invite emails contain a URL of the form
//   https://sso/m/mlw_<26 base32>
// rather than the raw GoTrue verify URL. A corporate email-security scanner
// (Defender SafeLinks, Mimecast, Proofpoint, …) following the email URL hits
// this route via HEAD/GET; both are idempotent and do not consume the
// underlying GoTrue OTP. Only the user's browser POST (from the form button
// on the GET interstitial) calls /internal/auth/magic-link-wrap/consume,
// which is the single mutator and the only path that reveals the GoTrue
// action_link. See docs/plans/magic-link-confirmation-interstitial-plan.md.
// ---------------------------------------------------------------------------

/**
 * Headers for /m/:wrap. The URL holds the wrap token, so no referrer leaves
 * the SSO. The interstitial posts its form back here, so it uses
 * same-origin (a browser sends Origin: null from a no-referrer page); every
 * other /m/ response posts nowhere and keeps no-referrer.
 */
function setWrapResponseHeaders(res: express.Response, referrerPolicy: 'no-referrer' | 'same-origin' = 'no-referrer'): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', referrerPolicy);
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
}

/**
 * The GoTrue action link with this browser's flow in its return address.
 * GoTrue returns to `redirect_to` when its host is the SSO (its site URL), so
 * the return address becomes an SSO address carrying `flow=<nonce>`; an
 * address elsewhere travels inside it as the SSO's own `redirect_to`, which
 * /callback checks before sending the person there.
 */
export function withFlowReturn(actionLink: string, sso: string, flow: string): string {
  let link: URL;
  try {
    link = new URL(actionLink);
  } catch {
    return actionLink;
  }
  const requested = link.searchParams.get('redirect_to');
  let target: URL | null = null;
  try {
    target = requested ? new URL(requested) : null;
  } catch {
    target = null;
  }
  if (!target || target.origin !== sso) {
    const onward = target ? requested : null;
    target = new URL(`${sso}/`);
    if (onward) target.searchParams.set('redirect_to', onward);
  }
  target.searchParams.set('flow', flow);
  link.searchParams.set('redirect_to', target.toString());
  return link.toString();
}

const APP_USER_INSPECT = '/internal/app-users/links/inspect';
const APP_USER_CONFIRM = '/internal/app-users/links/confirm';

async function appNameFor(projectId: string | null) {
  const context = projectId ? await fetchAppContext(projectId) : null;
  return { appName: context?.branding?.app_name?.trim() || 'Eve Horizon', branding: context?.branding ?? null };
}

// ---------------------------------------------------------------------------
// App users' sign-in links (`/m/mlw_<id>.<secret>`). The same scanner-safe
// page, but nothing here touches GoTrue or sets an SSO session: the POST
// confirms the link and hands a one-time code to the app's own callback in a
// form POST. See docs/plans/app-users-plan.md.
// ---------------------------------------------------------------------------

async function appUserHead(link: string, res: express.Response): Promise<void> {
  const inspect = await internalApiPost<AppUserLinkInspectResponse>(APP_USER_INSPECT, { link_token: link });
  if (!inspect || !inspect.found || inspect.expired || inspect.consumed) {
    res.status(410).end();
    return;
  }
  res.status(200).end();
}

async function appUserGet(link: string, req: express.Request, res: express.Response): Promise<void> {
  const inspect = await internalApiPost<AppUserLinkInspectResponse>(APP_USER_INSPECT, { link_token: link });
  if (!inspect || !inspect.found) {
    res.status(410).type('html').send(wrapExpiredHtml({ kind: 'app_user', projectId: null, redirectTo: null, appName: 'Eve Horizon' }));
    return;
  }
  console.log(`[wrap.get] mlw=${link.slice(0, 12)}... kind=app_user project=${inspect.project_id} get_count=${inspect.get_count} consumed=${inspect.consumed} expired=${inspect.expired}`);
  const { appName, branding } = await appNameFor(inspect.project_id);
  if (inspect.expired || inspect.consumed) {
    res.status(410).type('html').send(wrapExpiredHtml({ kind: 'app_user', projectId: null, redirectTo: null, appName }));
    return;
  }
  const flow = startSignInFlow(req, res);
  const csrfNonce = signWrapCsrf(link, flow);
  setWrapResponseHeaders(res, 'same-origin');
  res.status(200).type('html').send(renderInterstitialHtml({
    kind: 'app_user',
    appName,
    destinationHost: inspect.destination_host,
    email: inspect.email,
    wrapToken: link,
    csrfNonce,
    branding,
    nonce: cspNonce(res),
  }));
}

async function appUserPost(link: string, res: express.Response): Promise<void> {
  const result = await internalApiPost<AppUserLinkConfirmResponse>(APP_USER_CONFIRM, { link_token: link });
  if (!result) {
    res.status(502).type('html').send(wrapExpiredHtml({ kind: 'app_user', projectId: null, redirectTo: null, appName: 'Eve Horizon' }));
    return;
  }
  if (result.status !== 'ok') {
    console.warn(`[wrap.consume_failed] mlw=${link.slice(0, 12)}... kind=app_user reason=${result.status}`);
    const message = result.status === 'full'
      ? 'This app is not taking new sign-ups right now. Please try again later.'
      : undefined;
    res.status(410).type('html').send(wrapExpiredHtml({ kind: 'app_user', projectId: null, redirectTo: null, appName: 'Eve Horizon', message }));
    return;
  }
  let callback: URL;
  try {
    callback = new URL(result.callback_url);
  } catch {
    res.status(502).type('text').send('Bad callback');
    return;
  }
  console.log(`[wrap.consume] mlw=${link.slice(0, 12)}... kind=app_user callback_host=${callback.host}`);
  // The code goes in a form POST body; the page's referrer policy lets the
  // POST carry this origin, which the app checks.
  res.setHeader('Referrer-Policy', 'strict-origin');
  const { appName } = await appNameFor(result.project_id);
  res.status(200).type('html').send(renderAppUserHandoffHtml({
    appName,
    callbackUrl: callback.toString(),
    code: result.code,
    nonce: cspNonce(res),
  }));
}

export function registerWrapRoutes(app: Express): void {
  app.head('/m/:wrap', async (req, res) => {
    setWrapResponseHeaders(res);
    const wrap = (req.params.wrap as string) || '';
    if (isAppUserLinkToken(wrap)) {
      await appUserHead(wrap, res);
      return;
    }
    if (!isValidWrapToken(wrap)) {
      res.status(410).end();
      return;
    }
    const inspect = await internalApiPost<WrapInspectResponse>('/internal/auth/magic-link-wrap/inspect', { wrap_token: wrap });
    if (!inspect || !inspect.found) {
      res.status(410).end();
      return;
    }
    console.log(`[wrap.head] mlw=${wrap.slice(0, 12)}... project=${inspect.project_id ?? 'none'} get_count=${inspect.get_count} consumed=${inspect.consumed} expired=${inspect.expired}`);
    if (inspect.expired || inspect.consumed) {
      res.status(410).end();
      return;
    }
    res.status(200).end();
  });

  app.get('/m/:wrap', async (req, res) => {
    setWrapResponseHeaders(res);
    const wrap = (req.params.wrap as string) || '';
    if (isAppUserLinkToken(wrap)) {
      await appUserGet(wrap, req, res);
      return;
    }
    if (!isValidWrapToken(wrap)) {
      res.status(410).type('html').send(wrapExpiredHtml({ kind: null, projectId: null, redirectTo: null, appName: 'Eve Horizon' }));
      return;
    }
    const inspect = await internalApiPost<WrapInspectResponse>('/internal/auth/magic-link-wrap/inspect', { wrap_token: wrap });
    if (!inspect || !inspect.found) {
      res.status(410).type('html').send(wrapExpiredHtml({ kind: null, projectId: null, redirectTo: null, appName: 'Eve Horizon' }));
      return;
    }
    console.log(`[wrap.get] mlw=${wrap.slice(0, 12)}... project=${inspect.project_id ?? 'none'} get_count=${inspect.get_count} consumed=${inspect.consumed} expired=${inspect.expired}`);

    const context = await fetchAppContext(inspect.project_id ?? undefined);
    const appName = context?.branding?.app_name?.trim() || 'Eve Horizon';
    const branding = context?.branding ?? null;

    if (inspect.expired || inspect.consumed) {
      res.status(410).type('html').send(wrapExpiredHtml({
        kind: inspect.kind,
        projectId: inspect.project_id,
        redirectTo: inspect.redirect_to,
        appName,
      }));
      return;
    }

    // Only echo the destination host once we've validated the redirect against
    // the project-aware allowlist. /callback remains the final authority, but
    // showing an unvalidated host on the interstitial would let an attacker
    // splash a trusted-looking page through their own URL.
    let destinationHost: string | null = null;
    if (inspect.redirect_to) {
      const allowedOrigins = context?.auth?.allowed_redirect_origins ?? [];
      if (isAllowedRedirect(inspect.redirect_to, { allowedOrigins })) {
        try { destinationHost = new URL(inspect.redirect_to).host; } catch { /* ignore */ }
      }
    }

    // The form's CSRF value is bound to this browser's flow (its state
    // cookie), so a value read in another browser does not work here.
    const flow = startSignInFlow(req, res);
    const csrfNonce = signWrapCsrf(wrap, flow);
    setWrapResponseHeaders(res, 'same-origin');
    res.status(200).type('html').send(renderInterstitialHtml({
      kind: inspect.kind,
      appName,
      destinationHost,
      wrapToken: wrap,
      csrfNonce,
      branding,
      nonce: cspNonce(res),
    }));
  });

  app.post('/m/:wrap', express.urlencoded({ extended: false }), async (req, res) => {
    setWrapResponseHeaders(res);
    const wrap = (req.params.wrap as string) || '';
    const appUserLink = isAppUserLinkToken(wrap);
    if (!appUserLink && !isValidWrapToken(wrap)) {
      res.status(410).type('html').send(wrapExpiredHtml({ kind: null, projectId: null, redirectTo: null, appName: 'Eve Horizon' }));
      return;
    }
    // Only the SSO's own page posts here.
    if (req.headers.origin !== ssoOrigin(req)) {
      console.warn(`[wrap.consume_failed] mlw=${wrap.slice(0, 12)}... reason=origin`);
      res.status(403).type('text').send('Forbidden');
      return;
    }
    const csrf = typeof req.body?.csrf === 'string' ? req.body.csrf : '';
    const flow = currentFlowNonce(req);
    if (!verifyWrapCsrf(wrap, flow, csrf)) {
      // Not this browser's form (or its flow cookie lapsed): show the page
      // again, which starts a flow here. Nothing is consumed.
      console.warn(`[wrap.consume_failed] mlw=${wrap.slice(0, 12)}... reason=csrf_mismatch`);
      res.redirect(303, `/m/${encodeURIComponent(wrap)}`);
      return;
    }
    if (appUserLink) {
      await appUserPost(wrap, res);
      return;
    }
    const result = await internalApiPost<WrapConsumeResponse>('/internal/auth/magic-link-wrap/consume', { wrap_token: wrap });
    if (!result) {
      res.status(502).type('html').send(wrapExpiredHtml({ kind: null, projectId: null, redirectTo: null, appName: 'Eve Horizon' }));
      return;
    }
    if (result.status !== 'ok') {
      console.warn(`[wrap.consume_failed] mlw=${wrap.slice(0, 12)}... reason=${result.status}`);
      // Re-inspect so we can render the right expired-page copy (magic-link vs
      // invite) and look up branding via the project. Inspect on a consumed
      // row is safe — it never mutates consumed_at.
      const inspectAfter = result.status === 'unknown'
        ? null
        : await internalApiPost<WrapInspectResponse>('/internal/auth/magic-link-wrap/inspect', { wrap_token: wrap });
      const kind = inspectAfter && inspectAfter.found ? inspectAfter.kind : null;
      const projectId = inspectAfter && inspectAfter.found ? inspectAfter.project_id : null;
      const redirectTo = inspectAfter && inspectAfter.found ? inspectAfter.redirect_to : null;
      const context = projectId ? await fetchAppContext(projectId) : null;
      const appName = context?.branding?.app_name?.trim() || 'Eve Horizon';
      res.status(410).type('html').send(wrapExpiredHtml({ kind, projectId, redirectTo, appName }));
      return;
    }
    console.log(`[wrap.consume] mlw=${wrap.slice(0, 12)}... project=${result.project_id ?? 'none'} kind=${result.kind}`);
    // The person confirmed the link in this browser: GoTrue returns to the
    // SSO with this browser's flow, which /callback compares with the cookie.
    const confirmedFlow = startSignInFlow(req, res);
    res.redirect(302, withFlowReturn(result.gotrue_action_link, ssoOrigin(req), confirmedFlow));
  });
}
