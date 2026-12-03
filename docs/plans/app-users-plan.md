# App users: open sign-up and email-link sign-in without org membership

Status: design v2, December 2026, after an adversarial review. Issue:
eve-horizon#16.

## Summary

A public product deployed on Eve needs a kind of person Eve does not have
today: a customer who signs up on the app's own site, uses that one app, and
belongs to no org. This plan adds **app users**:

- the app's own backend asks Eve for a sign-in link for an email address;
- the app sends that link in its own email;
- one click, through Eve's scanner-safe confirmation page, confirms the
  address and hands the app a one-time code, which the app's backend
  exchanges for a session;
- the session lives in a first-party cookie on the app's own origin, so it
  lasts in Safari and Firefox on a custom domain.

Three choices shape everything else.

1. **App users are their own identity space.** An app user is a row in
   `app_users`, keyed by (project, environment, address). It is not a
   `users` row, has no GoTrue identity, and is never the subject of any
   Eve token. Nothing that grants access on the platform (org and project
   memberships, invites, bindings, `/auth/mint`, `/auth/exchange`, the SSO
   session) can ever see or attach it.
2. **The session is opaque and lives with the app.** Eve keeps only a hash
   of it. The app's backend resolves it through its own service token. An
   app user never holds a JWT, so no token can carry more than "this person
   is signed in to this app in this environment".
3. **The code goes only to the environment's own callback.** The manifest
   names a callback path. Eve accepts a callback origin only when it is one
   of that environment's own hosts, and delivers the code by a form POST,
   never in a URL.

Why not GoTrue: a link the app's service mints proves nothing about who
reads the email, because the service can open it itself. If that link
produced a GoTrue or SSO session, a compromised app backend could mint a
link for an org admin's address and hold the admin's session. In a separate
identity space a link is worth one app's session in one environment,
whoever the address belongs to.

## Data model (migration 00126)

- **`app_users`**: `id` (`apu_...`), `project_id`, `env_name`, `email`
  (as given), `created_at`, `last_sign_in_at`; unique
  `(project_id, env_name, lower(email))`. Preview and production of the same
  project share nothing.
- **`app_sessions`**: `id` (`aps_...`), `app_user_id`, `token_hash`
  (SHA-256 of 32 random bytes), `created_at`, `last_used_at`, `expires_at`
  (sliding), `revoked_at`. Project and environment come from the app user.
- **`magic_link_wraps`** gains kind `app_user`:
  - `gotrue_action_link` becomes nullable, null exactly for `app_user`;
  - new columns `env_name`, `app_email`, `app_user_id` (set at
    confirmation), `app_state` (the app's opaque value, at most 8,192
    characters), `callback_url`, `secret_hash`, `code_hash`,
    `code_expires_at`, `code_used_at`.

## Manifest

```yaml
x-eve:
  auth:
    app_users:
      enabled: true
      callback_path: /auth/eve/callback   # required when enabled
      max: 5000              # optional ceiling on app users per environment
      link_ttl_minutes: 60   # 5 to 1440
      session_days: 30       # 1 to 90, sliding
services:
  api:
    x-eve:
      permissions: [app_users:write]
```

`app_users` is orthogonal to `org_access`: the same app may admit org
members through the SSO as today, and app users through their own path.
Without `app_users.enabled`, every app-user route answers 404.

## The flow

1. **Mint a link.** The app's service calls:

   ```http
   POST /projects/{project_id}/envs/{env}/app-users/links
   Authorization: Bearer $EVE_SERVICE_TOKEN     # app_users:write, same project and env
   { "email": "ada@example.com",
     "origin": "https://app.example.com",
     "create": true,
     "state": "<opaque, up to 8192 chars>" }
   ```

   The reply is `{ link, expires_at, known, app_user_id }`.

   - `origin` must be one of this environment's own hosts: its default
     hosts, its aliases or its verified custom domains. Eve appends the
     manifest's `callback_path`. The caller never names a path.
   - `known` says whether the address is already an app user here.
   - `create: false` for an unknown address returns 404 and writes nothing.
   - Nothing is enrolled yet: an app user exists only once someone has
     opened the link and confirmed.
   - Limits: 5 links per address per environment in 15 minutes, and 500
     links per environment per hour for addresses that are not app users
     yet (so a flood of new addresses never locks out existing app users).
     Past either, 429 with `Retry-After`. Counting and minting run under one
     lock per environment. These are a backstop: the app should also limit
     its own form by client.
   - The link is `https://<sso>/m/mlw_<id>.<secret>`. Only a hash of the
     secret is stored. It lasts `link_ttl_minutes`.

2. **Confirm.** The person opens the link: the SSO's existing page, with
   one button and the whole address, so a person sent someone else's link
   sees whose it is (a masked address can look like their own). The SSO's
   pages cannot be framed. HEAD and GET
   consume nothing, so mail scanners cannot use it up.
   - The button's POST (same-origin, flow-bound CSRF, as today) calls the
     internal consume.
   - The callback is checked again: still one of the environment's own
     hosts, at the manifest's current path. Otherwise the link has expired.
   - For an `app_user` wrap, consume marks the wrap used, enrols the
     address if it is new (refusing past `max`), and mints a one-time code:
     32 random bytes, stored hashed, valid for 60 seconds.
   - The SSO answers with a page that form-POSTs `eve_code` to the
     callback URL (a script submits it; a button does without script). The
     page sends `Referrer-Policy: strict-origin`, so the POST carries the
     SSO's origin.
   - No GoTrue call, no SSO cookie.

3. **Exchange.** At the callback the app checks that the request is a POST
   whose `Origin` is the SSO's, then its backend calls:

   ```http
   POST /projects/{project_id}/envs/{env}/app-sessions
   Authorization: Bearer $EVE_SERVICE_TOKEN
   { "code": "..." }
   ```

   The reply is `{ session, expires_at, app_user: { id, email }, state }`.
   - The code works once, within 60 seconds, only for the environment that
     minted the link, and only while app users are on and the app user
     still exists.
   - `state` is the value the app gave when it minted the link. It never
     travels in a URL.
   - The app sets `session` in a `__Host-` cookie (HttpOnly, Secure,
     SameSite=Lax, Path=/) and answers 303 with
     `Referrer-Policy: no-referrer`.

4. **Use.** To learn who is signed in, the app's backend calls
   `POST .../app-sessions/resolve` with `{ "session": "..." }`.
   - The reply is the app user and the session's expiry.
   - Each resolve slides `expires_at` to `session_days` from now, written
     at most hourly.
   - A revoked or expired session or a removed app user answers 401. With
     `app_users` switched off, every route answers 404; the SDK reads both
     as signed out.

5. **Sign out.** `POST .../app-sessions/end` with `{ "session": "..." }`
   revokes it. Apps check `Origin` on their sign-out route and on every
   other route that changes anything: `SameSite=Lax` does not stop a sibling
   host of the same site (another app under a shared domain) from posting
   with the cookie.

6. **Manage.** Each route takes `app_users:read` or `app_users:write`, from
   that environment's service token or an owner or admin of the project or
   its org:

   | Route | What it does |
   |---|---|
   | `GET /projects/{id}/envs/{env}/app-users?email=` | List, optionally by address |
   | `GET /projects/{id}/envs/{env}/app-users/{app_user_id}` | Show one |
   | `DELETE /projects/{id}/envs/{env}/app-users/{app_user_id}` | Remove the app user: its sessions, codes and every pending link for the address go in the same statement |

   The CLI gives `eve project app-users list|show|remove --env`.
   Deleting an environment removes its app users, so a later environment
   of the same name starts with none.

## Walls

| # | Wall | How |
|---|---|---|
| W1 | An app user can never act on the platform | Not a `users` row, never a token subject. No Eve route takes an app session as a bearer |
| W2 | A link is worth one app's session in one environment | Its code goes only to that environment's own host at the manifest's path, and redeems only through that environment's service token |
| W3 | No planted sign-in | The code travels in a form POST from the SSO, lasts 60 seconds, and the app takes it only with the SSO's `Origin`. The confirmation page shows the whole address and cannot be framed |
| W4 | Preview cannot reach production's customers | App users, limits and `max` are per environment. A service token sees only its own environment. `app_users:*` never goes into a job token |
| W5 | No enumeration across apps | Nothing is shared between projects or environments. Events carry the app user's id, never the address or its hash |
| W6 | Removal is immediate | `DELETE` removes sessions, codes and every pending link for the address in one statement. The next resolve is 401 |
| W7 | Stored secrets are hashes | Link secrets, codes and sessions are stored as SHA-256 hashes |

### Platform lockdown alongside

The review turned up general gaps. These changes lock the platform down for
everyone and are named as breaking changes in the release notes.

| # | Change | Before | After |
|---|---|---|---|
| L1 | Creating an org | Any user token holds `orgs:create` (member baseline) | System admins only: the routes check it, and custom roles and service-principal scopes may not carry `orgs:create` unless a system admin grants them |
| L4 | SSO `/session` for an app origin | Under an `audit` or `legacy` instance profile, an app on the cluster domain can receive the visitor's platform token | The session-origin, app-access and audience-token rules hold whatever the profile: an app gets an audience token for a person its policy admits, or nothing. Only the Eve dashboard gets a platform token |
| L6 | Framing the SSO | Its pages could be framed, and apps on the cluster domain share its site | `frame-ancestors 'none'` and `X-Frame-Options: DENY` on every SSO response. The confirm button on sign-in link pages works only once the page has been in front for a moment, and stops while it is not |
| L7 | Platform host names | The dashboard's host and the aliases `dashboard`, `auth` and `ingress` were open to claims | Reserved: refused as custom domains and aliases, and never served at deploy, even under a claim made earlier |
| L5 | Routes without a permission rule | Easy to add by mistake | A test fails the build when a controller route has none of `@Public`, `@RequirePermission` or `@ChecksOwnCaller`. The last marks a route that checks its caller in its own code (self-or-admin routes, token minting); each one is listed in the test's failure message when it goes missing |

Limits are per address: past five links in 15 minutes, requests for that
address wait, and the links already sent keep working.

## SDK

`@eve-horizon/auth` adds `eveAppSessions()`. It is framework-neutral: it
takes plain values and returns cookie header strings, and uses `fetch`. It
reads `EVE_API_URL`, `EVE_SSO_URL`, `EVE_PROJECT_ID`, `EVE_ENV_NAME` and
`EVE_SERVICE_TOKEN` from the service's environment.

```ts
const sessions = eveAppSessions();
const { link, known } = await sessions.link({ email, origin, state, create });
const result = await sessions.callback({ method, origin, body });  // { setCookie, user, state }
const session = await sessions.current(cookieHeader);               // { user, expiresAt, setCookie } or null
const { setCookie } = await sessions.end(cookieHeader);
```

The user is `{ kind: 'app_user', id, email }`.

- `callback` refuses anything but a POST whose `Origin` is the SSO's (405,
  403), then exchanges `eve_code`. Its errors are `EveAppSessionError` with
  the status to answer.
- The cookie is `__Host-eve_app_session` (HttpOnly, Secure, SameSite=Lax,
  Path=/). Against a local http SSO it drops the prefix and `Secure`, as Eve
  then allows http callbacks.
- `current` returns the cookie again with its lifetime moved on, so the
  browser keeps a session as long as Eve does. Setting it is optional.
- `link` throws `EveAppSessionError` with `retryAfter` on 429.

## Audit

Events on the project's spine, carrying the app user's id and environment:
`auth.app_user.link_minted` (`known` only, no id for a new address),
`auth.app_user.enrolled`, `auth.app_user.signed_in`,
`auth.app_user.signed_out`, `auth.app_user.removed`.

## Acceptance

The ten checks in eve-horizon#16, read for this design:

- "lands on `redirect_to` with a session" means: lands on the app's
  callback, which exchanges the code for a session;
- "the token has `aud: eve-app:...`" means: the app user holds no Eve token
  at all, only the app's opaque session;
- "a second call returns `created: false`" means `known: true`.

Each check has an integration test. Check 7 (Safari and Firefox on a custom
domain) is proven on a real deployment.

## Later (P1 and after)

- The hosted `/login` page sending app-user links (needs its own limit
  bucket, so it cannot exhaust an app's).
- Eve-sent email for app users, with a From address per project.
- A short-lived app-audience token for an app user, if an app needs one.
- A path from app user to customer org; passkeys; changing an address.
