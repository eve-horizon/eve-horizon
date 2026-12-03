/**
 * App users: people who sign up and sign in to one environment of an app by
 * an email link, with no Eve org. Eve keeps the identity and the session;
 * the app keeps the session secret in a first-party cookie and asks Eve, with
 * its own service token, who is signed in.
 *
 *   const sessions = eveAppSessions();
 *   const { link } = await sessions.link({ email, origin: 'https://app.example.com' });
 *   // ...send `link` in the app's own email...
 *
 *   // At the manifest's callback_path (a POST from Eve's sign-in page):
 *   const { setCookie, user, state } = await sessions.callback({ method, origin, body });
 *   // answer 303 to the app's page, with Set-Cookie and Referrer-Policy: no-referrer
 *
 *   const session = await sessions.current(req.headers.cookie);  // null when signed out
 *   const { setCookie } = await sessions.end(req.headers.cookie);
 *
 * The cookie is SameSite=Lax, which does not stop a page on a sibling host of
 * the same site (other apps under one shared domain) from posting to the app
 * with it. Check the request's Origin on every route that changes anything,
 * sign-out included, and refuse any origin that is not the app's own.
 *
 * Framework-neutral: it takes plain values, returns header strings and uses
 * fetch. It reads EVE_API_URL, EVE_SSO_URL, EVE_PROJECT_ID, EVE_ENV_NAME and
 * EVE_SERVICE_TOKEN, which Eve injects into every deployed service.
 */

export interface EveAppUser {
  kind: 'app_user';
  id: string;
  email: string;
}

export interface EveAppSession {
  user: EveAppUser;
  expiresAt: string;
  /** The cookie again, with its lifetime moved on to match the session's. */
  setCookie: string;
}

export interface EveAppSessionsOptions {
  eveApiUrl?: string;
  ssoUrl?: string;
  projectId?: string;
  envName?: string;
  serviceToken?: string;
  /** The cookie's name without its prefix. Default `eve_app_session`. */
  cookieName?: string;
}

export interface EveAppLinkRequest {
  email: string;
  /** One of this environment's own origins, such as https://app.example.com. */
  origin: string;
  /** False: only an existing app user gets a link (404 otherwise). Default true. */
  create?: boolean;
  /** Opaque to Eve, handed back by `callback`. Never put in a URL. */
  state?: string;
}

export interface EveAppLink {
  link: string;
  expiresAt: string;
  /** True when the address is already an app user in this environment. */
  known: boolean;
  appUserId: string | null;
}

export interface EveAppCallbackRequest {
  method: string | undefined;
  /** The request's Origin header. */
  origin: string | undefined | null;
  /** The form body: a urlencoded string, URLSearchParams or parsed fields. */
  body: string | URLSearchParams | Record<string, unknown> | undefined | null;
}

export interface EveAppCallbackResult {
  setCookie: string;
  user: EveAppUser;
  state: string | null;
  expiresAt: string;
}

/** A refusal from Eve or from the callback checks, with the HTTP status to answer. */
export class EveAppSessionError extends Error {
  readonly status: number;
  /** Seconds to wait, when Eve answered 429. */
  readonly retryAfter?: number;

  constructor(status: number, message: string, retryAfter?: number) {
    super(message);
    this.name = 'EveAppSessionError';
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const SECRET = /^[A-Za-z0-9_-]{16,256}$/;

export function eveAppSessions(options: EveAppSessionsOptions = {}) {
  const settings = () => {
    const apiUrl = options.eveApiUrl ?? process.env.EVE_API_URL;
    const ssoUrl = options.ssoUrl ?? process.env.EVE_SSO_URL;
    const projectId = options.projectId ?? process.env.EVE_PROJECT_ID;
    const envName = options.envName ?? process.env.EVE_ENV_NAME;
    const token = options.serviceToken ?? process.env.EVE_SERVICE_TOKEN;
    const missing = Object.entries({ EVE_API_URL: apiUrl, EVE_SSO_URL: ssoUrl, EVE_PROJECT_ID: projectId, EVE_ENV_NAME: envName, EVE_SERVICE_TOKEN: token })
      .filter(([, value]) => !value)
      .map(([name]) => name);
    if (missing.length > 0) throw new Error(`eveAppSessions needs ${missing.join(', ')}`);
    const sso = new URL(ssoUrl!);
    // Eve sends codes only to https callbacks unless the SSO itself is http
    // (a local cluster), so the cookie is Secure and __Host- in the same case.
    const secure = sso.protocol === 'https:';
    const base = options.cookieName ?? 'eve_app_session';
    return {
      apiUrl: apiUrl!.replace(/\/$/, ''),
      ssoOrigin: sso.origin,
      path: `/projects/${encodeURIComponent(projectId!)}/envs/${encodeURIComponent(envName!)}`,
      token: token!,
      secure,
      cookieName: secure ? `__Host-${base}` : base,
    };
  };

  async function call<T>(path: string, body: unknown): Promise<T> {
    const s = settings();
    const response = await fetch(`${s.apiUrl}${s.path}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response.ok) return (await response.json()) as T;
    const retry = Number(response.headers.get('retry-after'));
    let message = `Eve answered ${response.status}`;
    try {
      const detail = (await response.json()) as { message?: unknown };
      if (typeof detail.message === 'string') message = detail.message;
    } catch {
      // keep the status message
    }
    throw new EveAppSessionError(response.status, message, Number.isFinite(retry) && retry > 0 ? retry : undefined);
  }

  function cookie(value: string, expiresAt: string | null): string {
    const s = settings();
    const maxAge = expiresAt === null ? 0 : Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
    return [`${s.cookieName}=${value}`, 'Path=/', `Max-Age=${maxAge}`, 'HttpOnly', 'SameSite=Lax', ...(s.secure ? ['Secure'] : [])].join('; ');
  }

  function sessionFrom(cookieHeader: string | undefined | null): string | null {
    if (!cookieHeader) return null;
    const name = settings().cookieName;
    for (const part of cookieHeader.split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0 && part.slice(0, eq).trim() === name) {
        const value = part.slice(eq + 1).trim();
        return SECRET.test(value) ? value : null;
      }
    }
    return null;
  }

  return {
    /** The cookie this app's sessions live in. */
    get cookieName(): string {
      return settings().cookieName;
    },

    /** Ask Eve for a sign-in link to send in the app's own email. */
    async link(request: EveAppLinkRequest): Promise<EveAppLink> {
      const result = await call<{ link: string; expires_at: string; known: boolean; app_user_id: string | null }>(
        '/app-users/links',
        { email: request.email, origin: request.origin, create: request.create ?? true, ...(request.state === undefined ? {} : { state: request.state }) },
      );
      return { link: result.link, expiresAt: result.expires_at, known: result.known, appUserId: result.app_user_id };
    },

    /**
     * Handle the POST Eve's sign-in page makes to the manifest's callback_path:
     * check it came from Eve's SSO, exchange the one-time code, and return the
     * session cookie. Answer it with a 303 and `Referrer-Policy: no-referrer`.
     */
    async callback(request: EveAppCallbackRequest): Promise<EveAppCallbackResult> {
      if ((request.method ?? '').toUpperCase() !== 'POST') {
        throw new EveAppSessionError(405, 'The sign-in callback takes only a POST');
      }
      if (request.origin !== settings().ssoOrigin) {
        throw new EveAppSessionError(403, "The sign-in callback takes only a POST from Eve's sign-in page");
      }
      const code = formField(request.body, 'eve_code');
      if (!code || !SECRET.test(code)) throw new EveAppSessionError(400, 'No sign-in code');
      const result = await call<{ session: string; expires_at: string; app_user: EveAppUser; state: string | null }>(
        '/app-sessions',
        { code },
      );
      return { setCookie: cookie(result.session, result.expires_at), user: result.app_user, state: result.state, expiresAt: result.expires_at };
    },

    /** Who is signed in, from the request's Cookie header; null when nobody is. */
    async current(cookieHeader: string | undefined | null): Promise<EveAppSession | null> {
      const session = sessionFrom(cookieHeader);
      if (!session) return null;
      try {
        const result = await call<{ expires_at: string; app_user: EveAppUser }>('/app-sessions/resolve', { session });
        return { user: result.app_user, expiresAt: result.expires_at, setCookie: cookie(session, result.expires_at) };
      } catch (error) {
        if (error instanceof EveAppSessionError && signedOut(error.status)) return null;
        throw error;
      }
    },

    /**
     * End the session in the Cookie header and return a cookie that clears it.
     * Check the request's Origin on the app's sign-out route before calling,
     * as on every route that changes anything.
     */
    async end(cookieHeader: string | undefined | null): Promise<{ setCookie: string }> {
      const session = sessionFrom(cookieHeader);
      if (session) {
        try {
          await call('/app-sessions/end', { session });
        } catch (error) {
          if (!(error instanceof EveAppSessionError && signedOut(error.status))) throw error;
        }
      }
      return { setCookie: cookie('', null) };
    },
  };
}

/** 401: no such session. 404: app users are off here, so nobody is signed in. */
function signedOut(status: number): boolean {
  return status === 401 || status === 404;
}

function formField(body: EveAppCallbackRequest['body'], name: string): string | null {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') return new URLSearchParams(body).get(name);
  if (body instanceof URLSearchParams) return body.get(name);
  const value = (body as Record<string, unknown>)[name];
  return typeof value === 'string' ? value : null;
}
