-- 00126_app_users.sql
-- App users: people who sign in to one environment of one project's app by
-- an email link, with no org membership. See docs/plans/app-users-plan.md.
--
--   * app_users is its own identity space: one row per (project,
--     environment, address). It is not a users row, has no GoTrue identity
--     and is never the subject of an Eve token.
--   * app_sessions holds an app user's sessions. Only a hash of each
--     session secret is stored.
--   * magic_link_wraps gains the kind 'app_user'. Such a wrap carries no
--     GoTrue link. Its link carries a secret stored only as a hash.
--     Confirming it enrols the address (if new) and mints a one-time code,
--     stored hashed, that the app's service exchanges for a session. The
--     app's opaque state rides on the wrap and is handed back at the
--     exchange, never in a URL.
--
-- Rollback: a release without app users ignores the new tables and columns.
-- Its code inserts only 'magic_link' and 'invite' wraps with a GoTrue link,
-- which the new constraints still accept. Its wrap queries do not skip
-- 'app_user' rows, but its SSO takes only a bare wrap id and an app-user
-- link never shows one (it is always id.secret), so pending app-user links
-- just stop working until the release returns.

SET LOCAL lock_timeout = '5s';

CREATE TABLE app_users (
  id               text PRIMARY KEY,
  project_id       text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  env_name         text NOT NULL,
  email            text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_sign_in_at  timestamptz
);

CREATE UNIQUE INDEX app_users_project_env_email_idx
  ON app_users (project_id, env_name, lower(email));

CREATE TABLE app_sessions (
  id            text PRIMARY KEY,
  app_user_id   text NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  token_hash    text NOT NULL UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz
);

CREATE INDEX app_sessions_app_user_idx ON app_sessions (app_user_id);
CREATE INDEX app_sessions_expiry_idx ON app_sessions (expires_at);

ALTER TABLE magic_link_wraps
  ALTER COLUMN gotrue_action_link DROP NOT NULL,
  DROP CONSTRAINT magic_link_wraps_kind_check,
  ADD CONSTRAINT magic_link_wraps_kind_check CHECK (kind IN ('magic_link', 'invite', 'app_user')),
  ADD COLUMN env_name text,
  ADD COLUMN app_email text,
  ADD COLUMN app_user_id text REFERENCES app_users(id) ON DELETE CASCADE,
  ADD COLUMN app_state text,
  ADD COLUMN callback_url text,
  ADD COLUMN secret_hash text,
  ADD COLUMN code_hash text,
  ADD COLUMN code_expires_at timestamptz,
  ADD COLUMN code_used_at timestamptz,
  -- Set when the address was not an app user at minting: these links alone
  -- count toward an environment's link limit.
  ADD COLUMN minted_for_new_address boolean NOT NULL DEFAULT false,
  -- An app-user wrap has no GoTrue link and names its project, environment,
  -- address, callback and secret; every other wrap has a GoTrue link and no
  -- app fields.
  ADD CONSTRAINT magic_link_wraps_app_user_shape CHECK (
    CASE WHEN kind = 'app_user'
      THEN gotrue_action_link IS NULL
        AND project_id IS NOT NULL
        AND env_name IS NOT NULL
        AND app_email IS NOT NULL
        AND callback_url IS NOT NULL
        AND secret_hash IS NOT NULL
        AND (app_state IS NULL OR length(app_state) <= 8192)
      ELSE gotrue_action_link IS NOT NULL
        AND env_name IS NULL
        AND app_email IS NULL
        AND app_user_id IS NULL
        AND app_state IS NULL
        AND callback_url IS NULL
        AND secret_hash IS NULL
        AND code_hash IS NULL
    END
  );

CREATE UNIQUE INDEX magic_link_wraps_code_hash_idx
  ON magic_link_wraps (code_hash)
  WHERE code_hash IS NOT NULL;

-- Link limits count an environment's recent app-user wraps, per address and
-- for new addresses.
CREATE INDEX magic_link_wraps_app_user_recent_idx
  ON magic_link_wraps (project_id, env_name, created_at)
  WHERE kind = 'app_user';
