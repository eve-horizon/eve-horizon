import { escapeHtml, pageChrome } from './chrome.js';

/**
 * After an app user confirms their link: hand the one-time code to the app's
 * callback in a form POST, never in a URL. A script submits it at once; the
 * button does the same without script. The page's referrer policy is
 * strict-origin, so the POST carries the SSO's Origin, which the app checks.
 */
export function renderAppUserHandoffHtml(opts: {
  appName: string;
  callbackUrl: string;
  code: string;
  nonce: string | undefined;
}): string {
  const escapedAppName = escapeHtml(opts.appName);
  const head = `  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="strict-origin">
  <title>Signing in to ${escapedAppName}</title>`;

  const css = `    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0a0a0a; color: #e5e5e5;
      display: flex; align-items: center; justify-content: center;
      min-height: 100vh; padding: 1rem;
    }
    .container { width: 100%; max-width: 440px; text-align: center; }
    .card { background: #141414; border: 1px solid #262626; border-radius: 12px; padding: 2rem; }
    h1 { font-size: 1.125rem; font-weight: 600; color: #fff; margin-bottom: 1.25rem; }
    .btn { width: 100%; padding: 0.75rem 1rem; border: none; border-radius: 8px; font-size: 0.9375rem; font-weight: 500; cursor: pointer; background: #fff; color: #0a0a0a; }`;

  const script = opts.nonce
    ? `\n  <script nonce="${escapeHtml(opts.nonce)}">document.getElementById('handoff').submit();</script>`
    : '';
  const body = `  <div class="container">
    <div class="card">
      <h1>Signing you in to ${escapedAppName}</h1>
      <form id="handoff" method="POST" action="${escapeHtml(opts.callbackUrl)}">
        <input type="hidden" name="eve_code" value="${escapeHtml(opts.code)}">
        <button type="submit" class="btn">Continue to ${escapedAppName}</button>
      </form>
    </div>
  </div>${script}`;

  return pageChrome(body, { head, css });
}
