# App SSO Integration

> Add Eve SSO login to your app in ~25 lines of code.

## Prerequisites

- Your app is deployed to Eve (gets `EVE_SSO_URL`, `EVE_ORG_ID`, `EVE_API_URL` auto-injected)
- Or set these env vars manually for local development

## Backend Setup (Express)

Install:
```bash
npm install @eve-horizon/auth
```

Add middleware (~10 lines):
```typescript
import { eveUserAuth, eveAuthGuard, eveAuthConfig } from '@eve-horizon/auth';

// Parse tokens, check org membership (non-blocking)
app.use(eveUserAuth());

// Serve auth discovery config
app.get('/auth/config', eveAuthConfig());

// Protected route example
app.get('/auth/me', eveAuthGuard(), (req, res) => {
  res.json(req.eveUser);
});

// Protect all API routes
app.use('/api', eveAuthGuard());
```

For apps that are available to one or more customer orgs through
`x-eve.auth.org_access`, use the app-scoped middleware instead of binding
authorization to the project owner org:

```typescript
import { eveAppUserAuth, eveAuthGuard, eveAuthConfig } from '@eve-horizon/auth';

app.use(eveAppUserAuth());
app.get('/auth/config', eveAuthConfig());
app.use('/api', eveAuthGuard());
```

`eveAppUserAuth()` calls Eve API `GET /auth/app-access` with the user token,
selects an allowed org from `X-Eve-Org-Id`, `?eve_org_id=...`, or the first
allowed org, and attaches `req.eveUser` for that org.

## Frontend Setup (React)

Install:
```bash
npm install @eve-horizon/auth-react
```

Wrap your app (~15 lines):
```tsx
import { EveAuthProvider, EveLoginGate } from '@eve-horizon/auth-react';

function App() {
  return (
    <EveAuthProvider apiUrl="/api">
      <EveLoginGate>
        <ProtectedApp />
      </EveLoginGate>
    </EveAuthProvider>
  );
}
```

## How It Works

### Token Flow

1. User visits app -- `EveAuthProvider` checks `sessionStorage` for cached token
2. If no cached token -- probes SSO broker `/session?project_id=<project>` with
   credentials (the SSO's own host-only session cookie; apps can only see the
   `eve_sso` hint)
3. If SSO session exists -- gets a fresh app audience token (below), caches in `sessionStorage`
4. If no SSO session -- shows login form (SSO redirect or token paste)
5. All API requests include `Authorization: Bearer <token>` header

### App Audience Tokens

Whatever the instance [security profile](./security-profiles.md), `/session`
serves an app only from one of its own project's hosts (default
environment hosts, ingress aliases, verified custom domains, manifest
`allowed_redirect_origins`), only for a person the app's access policy
admits, and returns an **app audience token** instead of the platform token:

- `aud` is `eve-app:<EVE_PROJECT_ID>:<EVE_ENV_NAME>`, or
  `eve-app:<EVE_PROJECT_ID>` when the app's address names no environment;
- it has no `orgs` claim: read the person's orgs from Eve `/auth/app-access`
  (the SDK middleware does this);
- it lasts one hour: on a 401, ask `/session` again.

Eve's API takes such a token only on `/auth/me`, `/auth/app-access`,
`/auth/app-invites` and `/auth/token/verify`, with an `X-Eve-Audience`
header equal to the token's `aud`, and only for the app's own project. The
SDK sends that header itself. An app calling those routes without the SDK
sends the token's `aud` once it has checked it is one of its own:

```typescript
import { eveAudienceHeaders } from '@eve-horizon/auth';

await fetch(`${process.env.EVE_API_URL}/auth/me`, {
  headers: { Authorization: `Bearer ${token}`, ...eveAudienceHeaders(token) },
});
```

Only the Eve dashboard gets a platform token from `/session`. Apps on an
SDK older than app audience tokens find no identity in one and must upgrade.

### Auto-Injected Environment Variables

| Variable | Source | Description |
|----------|--------|-------------|
| `EVE_API_URL` | Platform deployer | Internal API URL for server-to-server calls |
| `EVE_PUBLIC_API_URL` | Platform deployer | Public-facing API URL (optional) |
| `EVE_SSO_URL` | Platform deployer | SSO broker URL |
| `EVE_ORG_ID` | Platform deployer | Organization ID |
| `EVE_PROJECT_ID` | Platform deployer | Project ID |
| `EVE_ENV_NAME` | Platform deployer | Environment name |

### Manifest Interpolation

Use `${SSO_URL}` in manifest env blocks:
```yaml
services:
  web:
    environment:
      MY_SSO_URL: "${SSO_URL}"
```

## API Reference

### Backend (`@eve-horizon/auth`)

#### `eveUserAuth(options?)`

Express middleware. Verifies Eve RS256 tokens and checks org membership.

- Non-blocking: unauthenticated requests pass through (use `eveAuthGuard()` to enforce)
- Attaches `req.eveUser: { id, email, orgId, role }` on success
- Extracts tokens from `Authorization: Bearer` header or `?token=` query param
- Options:
  - `orgId?: string` -- Override `EVE_ORG_ID` env var
  - `eveApiUrl?: string` -- Override `EVE_API_URL` env var
  - `strategy?: 'local' | 'remote'` -- JWKS verification (default) or HTTP verification

#### `eveAuthGuard()`

Express middleware. Returns 401 if `req.eveUser` is not set. Use after `eveUserAuth()`.

#### `eveAuthConfig()`

Express handler. Returns `{ sso_url, eve_api_url, eve_public_api_url, eve_org_id }` from env vars.

#### `eveAuthMiddleware(options?)`

Lower-level middleware for agent/job token verification. Attaches `req.agent` with full `EveTokenClaims`. Returns 401 on failure (blocking, unlike `eveUserAuth`).

- Options:
  - `eveApiUrl?: string` -- Override `EVE_API_URL` env var
  - `strategy?: 'remote' | 'local'` -- HTTP (default) or JWKS verification

#### `verifyEveToken(token, eveApiUrl?, options?)`

Verify a token locally using JWKS (fetched and cached from Eve API). Faster for high-throughput scenarios. Returns `EveTokenClaims`. A token with an `aud` is accepted only when the audience is one of the app's own (`options.audiences`, default `eveAppAudiences()`), and `claims.aud` reports it.

#### `verifyEveTokenRemote(token, eveApiUrl?, options?)`

Verify a token by calling the Eve API `/auth/token/verify` endpoint. Simplest approach -- no key management needed. Returns `EveTokenClaims`. Checks an app audience token against the app's own audiences first and sends it as `X-Eve-Audience`.

#### `eveAppAudiences(options?)` and `eveAudienceHeaders(token)`

`eveAppAudiences()` lists the audiences the app accepts, from `EVE_PROJECT_ID` and `EVE_ENV_NAME`. `eveAudienceHeaders(token)` returns `{ 'X-Eve-Audience': aud }` for an app audience token of this app, `{}` for a token without an audience, and throws for another app's token.

### Frontend (`@eve-horizon/auth-react`)

#### `<EveAuthProvider apiUrl="/api">`

Context provider. Handles session bootstrap, token caching, SSO probing. Fetches `/auth/config` from the backend to discover SSO URL.

#### `useEveAuth()`

Hook returning `{ user, loading, error, config, loginWithSso, loginWithToken, logout }`.

- `user: { id, email, orgId, role } | null`
- `loginWithSso()` -- redirect to SSO broker login page
- `loginWithToken(token: string)` -- validate and store a pasted token
- `logout()` -- clear stored token and reset state

#### `<EveLoginGate>`

Renders children when authenticated, login form otherwise. Props:
- `fallback?: ReactNode` -- custom login component (defaults to `EveLoginForm`)
- `loadingFallback?: ReactNode` -- custom loading component (defaults to null)

#### `<EveLoginForm>`

Built-in login UI with SSO and token paste modes. The SSO button is disabled when `sso_url` is not configured.

#### `createEveClient(baseUrl?)`

Fetch wrapper with automatic Bearer token injection. Returns `{ fetch, getToken }`.

```typescript
const client = createEveClient('/api');
const res = await client.fetch('/users');
```

#### `getStoredToken()` / `storeToken(token)` / `clearToken()`

Direct `sessionStorage` access for the cached Eve token.

## Advanced

### Token Paste Mode

For development or headless environments, use `eve auth token` to get a token and paste it:
```bash
eve auth token  # prints Bearer token
```

### SSE Authentication

The middleware supports `?token=` query parameter for Server-Sent Events:
```
GET /api/events?token=eyJ...
```

### Token Staleness

The `orgs` claim in JWT tokens reflects membership at token mint time. With default 1-day TTL, membership changes take up to 24h to reflect. For immediate membership checks, use `strategy: 'remote'`.

## Invite Email Branding

Projects can opt into app-branded invite emails with manifest metadata:

```yaml
x-eve:
  branding:
    app_name: "ACME Portal"
    app_logo_url: "https://sandbox.acme.example/assets/logo.svg"
    primary_color: "#1f6feb"
    email_from_name: "ACME Portal"
    reply_to_email: "support@acme.example"
    support_email: "support@acme.example"
    support_url: "https://acme.example/help"
```

Run `eve project sync` after editing the manifest. Invites sent with `eve org invite <email> --org <org_id> --project <project_id>` use the project branding for the email subject, body, and `From:` display name. The sender address remains the platform default in Phase 1.

## App-Scoped Magic-Link Login

Projects can opt into passwordless app login with the same manifest block that carries app branding:

```yaml
x-eve:
  branding:
    app_name: "ACME Portal"
    primary_color: "#1f6feb"
    email_from_name: "ACME Portal"
  auth:
    login_method: magic_link
    self_signup: false
    invite_requires_password: false
```

When `login_method: magic_link` is set, the app SSO page is branded for the project and shows email magic-link login instead of username/password. When `login_method: password_or_magic_link` is set explicitly under `x-eve.auth`, the page keeps password login and the secondary magic-link option, but the magic-link request still goes through Eve API so branding and app self-signup policy are enforced. If `x-eve.auth` is absent, existing app SSO behavior is preserved.

`self_signup: false` means unknown emails receive a generic success response but Eve does not call GoTrue and does not send an email. New users should be created through `eve org invite <email> --org <org_id> --project <project_id>`, and `invite_requires_password: false` lets invite acceptance establish the session and redirect to the app without `/set-password`.

Apps using `@eve-horizon/auth` and `@eve-horizon/auth-react` get project-aware SSO automatically because deployed services receive `EVE_PROJECT_ID`, `/auth/config` exposes it as `eve_project_id`, and the React provider includes `project_id` when redirecting to SSO.

## App Org Access And In-App Invites

Apps can declare the orgs they are available to. By default an app is limited
to its project owner org. Use `org_access.mode: allowlist` when the app should
serve specific customer orgs:

```yaml
x-eve:
  branding:
    app_name: "ACME Portal"
    primary_color: "#1f6feb"
    email_from_name: "ACME Portal"
  auth:
    login_method: magic_link
    self_signup: false
    invite_requires_password: false
    org_access:
      mode: allowlist
      allowed_orgs:
        - org_customer123
        - another-customer-slug
      invite:
        enabled: true
        admin_roles: [admin, owner]
        invited_role: member
```

Manifest sync resolves org slugs to canonical org IDs and stores the normalized
policy on the project. `invited_role` is fixed to `member`; app-facing invite
flows cannot create admins or owners.

Public app context exposes only a summary:

```http
GET /auth/app-context?project_id=proj_xxx
```

```json
{
  "project_id": "proj_xxx",
  "auth": {
    "login_method": "magic_link",
    "self_signup": false,
    "invite_requires_password": false,
    "org_access": {
      "mode": "allowlist",
      "multi_org": true,
      "invite_enabled": true,
      "domain_signup_enabled": false
    }
  }
}
```

The `domain_signup_enabled` boolean lets the SSO UI render a generic hint
("Use your work email to sign in") without revealing which domains are
allowed. The raw rule list is **never** returned by this public endpoint —
fetch `GET /auth/app-context/admin?project_id=...` with a project-admin
token to see each rule's `domain`, `target_org`, and `role`. See
"Domain-Based Signup" in [auth.md](./auth.md) for the full v2 rule-list
shape and the matching/audit flow.

Authenticated apps can fetch the current user's app-scoped orgs:

```http
GET /auth/app-access?project_id=proj_xxx
Authorization: Bearer <eve-user-token>
```

The response includes all allowed orgs the user belongs to and which of those
orgs can invite members:

```json
{
  "project_id": "proj_xxx",
  "orgs": [
    {
      "id": "org_customer123",
      "slug": "customer-123",
      "name": "Customer 123",
      "role": "admin",
      "capabilities": {
        "enter_app": true,
        "invite_members": true
      }
    }
  ],
  "admin_orgs": [
    {
      "id": "org_customer123",
      "slug": "customer-123",
      "name": "Customer 123",
      "role": "admin"
    }
  ]
}
```

In-app admin pages should call the app-scoped invite endpoint:

```http
POST /auth/app-invites
Authorization: Bearer <eve-user-token>
Content-Type: application/json

{
  "project_id": "proj_xxx",
  "org_id": "org_customer123",
  "email": "new.user@example.com",
  "redirect_to": "https://app.example.com/",
  "resend": false
}
```

The caller must be an `admin` or `owner` in the target org, the target org must
be allowed by the app policy, and app invites must be enabled. Eve creates a
regular member invite, sends the project-branded invite email, and carries the
target org through SSO as `eve_org_id` after the user accepts. Apps can use the
same project branding for invite and magic-link emails; only the email copy
differs.

React apps can build a small admin invite page with:

```tsx
import { useEveAppAccess } from '@eve-horizon/auth-react';

function InviteMembers() {
  const { adminOrgs, inviteMember } = useEveAppAccess();

  async function submit(email: string) {
    const org = adminOrgs[0];
    if (!org) return;
    await inviteMember({ orgId: org.id, email });
  }
}
```

## App Users (No Org)

A public product often needs customers who sign up on its own site, use that
one app and belong to no org. These are **app users**. They are separate from
Eve users:

- An app user belongs to one environment of one project, keyed by email
  address. Preview and production keep separate app users.
- An app user never holds an Eve token and can never act on the platform. The
  app keeps an opaque session in its own first-party cookie and asks Eve, with
  its service token, who is signed in.
- The app sends the sign-in email itself. Eve makes the link, shows the
  confirmation page and keeps the session.

The same app can admit org members through the SSO, as above, and app users
through their own path.

### Turn it on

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

Only the service that holds `app_users:write` mints links and handles
sessions, and only for its own environment. Without `app_users.enabled`,
every app-user route answers 404.

### The flow

1. **Link.** The app's backend asks for a sign-in link for an address, naming
   the origin the person is on. The origin must be one of the environment's
   own hosts: default hosts, aliases or verified custom domains. Eve adds the
   manifest's `callback_path`. The app sends the link in its own email.
2. **Confirm.** The link opens Eve's confirmation page, which shows the
   whole address and one button. Opening the page uses nothing up, so mail
   scanners cannot spend the link. The button enrols the address if it is new
   and posts a one-time code (valid 60 seconds) to the app's callback in a
   form POST.
3. **Exchange.** The app's callback checks that the POST came from Eve's SSO
   (its `Origin`), exchanges the code for a session, sets the cookie and
   redirects.
4. **Use.** On each request the app resolves the cookie's session through
   Eve. Each use extends the session to `session_days` from then.
5. **Sign out.** The app ends the session and clears the cookie.

With `@eve-horizon/auth`:

```typescript
import { eveAppSessions, EveAppSessionError } from '@eve-horizon/auth';

const sessions = eveAppSessions();

// Sign-up or sign-in form (limit it by client as well)
const { link } = await sessions.link({ email, origin: 'https://app.example.com', state });
await sendEmail(email, link);

// POST /auth/eve/callback
const { setCookie, user, state } = await sessions.callback({
  method: req.method,
  origin: req.headers.origin,
  body: rawFormBody,
});
res.writeHead(303, { Location: '/', 'Set-Cookie': setCookie, 'Referrer-Policy': 'no-referrer' });

// Any request
const session = await sessions.current(req.headers.cookie); // null when signed out

// POST /signout (check Origin is the app's own first)
const { setCookie: cleared } = await sessions.end(req.headers.cookie);
```

Apps on the cluster's shared domain are one site with each other, so
`SameSite=Lax` does not keep another app's pages from posting to yours: check
`Origin` on every route that changes something, not only sign-out. A custom
domain is its own site.

`state` (up to 8,192 characters) is opaque to Eve. It is stored with the link and handed back once at
the exchange, never in a URL. `create: false` on `link` gives a link only to
an address that is already an app user; otherwise 404 and nothing is
written. See [the SDK reference](./eve-auth-sdk.md#app-users) for every
option.

### Limits

- 5 links per address per environment in 15 minutes, and 500 per environment
  per hour for addresses that are not app users yet, so a flood of new
  addresses never locks out existing customers. Past either, 429 with
  `Retry-After`.
- `max`, when set, is checked when a new address confirms.

### API

Each route takes the environment's service token. The list, show and delete
routes also take an owner or admin of the project or its org
(`app_users:read`, `app_users:write`). Deleting an environment removes its
app users.

| Route | What it does |
|---|---|
| `POST /projects/{id}/envs/{env}/app-users/links` | Mint a sign-in link: `{ email, origin, create?, state? }` |
| `POST /projects/{id}/envs/{env}/app-sessions` | Exchange a code: `{ code }` |
| `POST /projects/{id}/envs/{env}/app-sessions/resolve` | Who is signed in: `{ session }` |
| `POST /projects/{id}/envs/{env}/app-sessions/end` | Sign out: `{ session }` |
| `GET /projects/{id}/envs/{env}/app-users?email=` | List |
| `GET /projects/{id}/envs/{env}/app-users/{app_user_id}` | Show one |
| `DELETE /projects/{id}/envs/{env}/app-users/{app_user_id}` | Remove: sessions, links and codes end at once |

The CLI gives `eve project app-users list|show|remove --env <env>`.

### Audit

Events on the project carry the app user's id and environment, never the
address: `auth.app_user.link_minted`, `auth.app_user.enrolled`,
`auth.app_user.signed_in`, `auth.app_user.signed_out` and
`auth.app_user.removed`.
