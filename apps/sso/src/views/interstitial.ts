import type { ProjectBranding } from '../types.js';
import { escapeHtml, isHttpsUrl, pageChrome, safeColor, scriptOpen } from './chrome.js';

/**
 * Holds the button until the page has been visible and in front for a moment,
 * and again whenever it leaves the front. A page that another site opens under
 * the person's pointer (the second click of a double-click) cannot take that
 * click. The script sits right after the button, so it holds the button as
 * the page loads; without script the button works at once.
 */
const ARM_SCRIPT = `(function () {
  var button = document.getElementById('confirm');
  var timer = null;
  function arm() {
    clearTimeout(timer);
    button.disabled = true;
    if (document.visibilityState === 'visible') timer = setTimeout(function () { button.disabled = false; }, 600);
  }
  function hold() { clearTimeout(timer); button.disabled = true; }
  arm();
  window.addEventListener('focus', arm);
  window.addEventListener('pageshow', arm);
  window.addEventListener('blur', hold);
  document.addEventListener('visibilitychange', function () { document.visibilityState === 'visible' ? arm() : hold(); });
})();`;

export function renderInterstitialHtml(opts: {
  kind: 'magic_link' | 'invite' | 'app_user';
  appName: string;
  destinationHost: string | null;
  /** An app user's whole address: whoever holds the link already knows it. */
  email?: string | null;
  wrapToken: string;
  csrfNonce: string;
  branding: ProjectBranding | null;
  /** The response's CSP nonce, for the script that holds the button. */
  nonce?: string;
}): string {
  const escapedAppName = escapeHtml(opts.appName);
  const isInvite = opts.kind === 'invite';
  const heading = isInvite
    ? `Accept invite to ${opts.appName}`
    : `Confirm sign-in to ${opts.appName}`;
  const buttonLabel = isInvite ? 'Accept invite' : 'Sign in';
  const destination = opts.destinationHost
    ? `${escapeHtml(opts.appName)} at <strong>${escapeHtml(opts.destinationHost)}</strong>`
    : escapeHtml(opts.appName);
  const destinationLine = opts.email
    ? `You'll be signed in to ${destination} as <strong>${escapeHtml(opts.email)}</strong>. If that is not your address, close this tab.`
    : `We'll send you to ${destination}.`;
  const helpText = isInvite
    ? 'This invite link can only be used once. If you didn\'t request it, you can close this tab.'
    : 'This sign-in link can only be used once. If you didn\'t request it, you can close this tab.';
  const primaryColor = safeColor(opts.branding?.primary_color);
  const primaryTextColor = primaryColor.toLowerCase() === '#ffffff' ? '#0a0a0a' : '#ffffff';
  const logoHtml = isHttpsUrl(opts.branding?.app_logo_url)
    ? `<img src="${escapeHtml(opts.branding.app_logo_url)}" alt="${escapedAppName}" referrerpolicy="no-referrer" style="display:block;max-width:160px;max-height:64px;margin:0 auto 0.75rem;">`
    : '';
  const action = `/m/${encodeURIComponent(opts.wrapToken)}`;

  const head = `  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="same-origin">
  <title>${escapeHtml(heading)}</title>`;

  const css = `    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0a0a0a; color: #e5e5e5;
      display: flex; align-items: center; justify-content: center;
      min-height: 100vh; padding: 1rem;
    }
    .container { width: 100%; max-width: 440px; }
    .logo { text-align: center; margin-bottom: 1.5rem; }
    .logo h1 { font-size: 1.5rem; font-weight: 700; color: #fff; letter-spacing: -0.025em; }
    .card { background: #141414; border: 1px solid #262626; border-radius: 12px; padding: 2rem; text-align: center; }
    .card h2 { font-size: 1.125rem; font-weight: 600; color: #fff; margin-bottom: 0.5rem; }
    .card p { color: #a3a3a3; font-size: 0.9375rem; line-height: 1.5; margin-bottom: 1.5rem; }
    .card p strong { color: #e5e5e5; }
    .btn { width: 100%; padding: 0.75rem 1rem; border: none; border-radius: 8px; font-size: 0.9375rem; font-weight: 500; cursor: pointer; }
    .btn-primary { background: ${primaryColor}; color: ${primaryTextColor}; }
    .btn-primary:hover { opacity: 0.88; }
    .btn:disabled { opacity: 0.55; cursor: default; }
    .help { color: #525252; font-size: 0.8125rem; line-height: 1.5; margin-top: 1.25rem; }
    .footer { text-align: center; margin-top: 1.5rem; font-size: 0.75rem; color: #525252; }`;

  const body = `  <div class="container">
    <div class="logo">
      ${logoHtml}
      <h1>${escapedAppName}</h1>
    </div>
    <div class="card">
      <h2>${escapeHtml(heading)}</h2>
      <p>${destinationLine}</p>
      <form method="POST" action="${escapeHtml(action)}" autocomplete="off">
        <input type="hidden" name="csrf" value="${escapeHtml(opts.csrfNonce)}">
        <button type="submit" id="confirm" class="btn btn-primary">${escapeHtml(buttonLabel)}</button>
      </form>
      ${scriptOpen(opts.nonce)}${ARM_SCRIPT}</script>
      <p class="help">${escapeHtml(helpText)}</p>
    </div>
    <div class="footer">Powered by Eve Horizon</div>
  </div>`;

  return pageChrome(body, { head, css });
}
