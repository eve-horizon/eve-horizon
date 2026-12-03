import type { Db } from '../client.js';

/**
 * App users: people signed in to one environment of one project's app by an
 * email link. Their own identity space: not users rows, never token
 * subjects. See docs/plans/app-users-plan.md.
 */
export interface AppUser {
  id: string;
  project_id: string;
  env_name: string;
  email: string;
  created_at: Date;
  last_sign_in_at: Date | null;
}

/** An app user's session. Only a hash of its secret is kept. */
export interface AppSession {
  id: string;
  app_user_id: string;
  token_hash: string;
  created_at: Date;
  last_used_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
}

/** A live session with its app user. */
export interface LiveAppSession {
  session_id: string;
  expires_at: Date;
  last_used_at: Date;
  app_user: AppUser;
}

/** What the confirmation page may show about a pending app-user link. */
export type AppUserLinkInspect =
  | {
      found: true;
      project_id: string;
      env_name: string;
      app_email: string;
      callback_url: string;
      expires_at: Date;
      expired: boolean;
      consumed: boolean;
      get_count: number;
    }
  | { found: false };

export type AppUserLinkConfirmResult =
  | {
      status: 'ok';
      project_id: string;
      env_name: string;
      app_user: AppUser;
      enrolled: boolean;
      callback_url: string;
      get_count: number;
      created_at: Date;
    }
  | { status: 'expired' }
  | { status: 'already_consumed' }
  | { status: 'full' }
  | { status: 'unknown' };

export interface RedeemedAppUserCode {
  wrap_id: string;
  app_user: AppUser;
  app_state: string | null;
}

export function appUserQueries(db: Db) {
  return {
    async findByEmail(projectId: string, envName: string, email: string): Promise<AppUser | null> {
      const [row] = await db<AppUser[]>`
        SELECT * FROM app_users
        WHERE project_id = ${projectId} AND env_name = ${envName} AND lower(email) = lower(${email})
      `;
      return row ?? null;
    },

    async findInEnv(projectId: string, envName: string, appUserId: string): Promise<AppUser | null> {
      const [row] = await db<AppUser[]>`
        SELECT * FROM app_users
        WHERE project_id = ${projectId} AND env_name = ${envName} AND id = ${appUserId}
      `;
      return row ?? null;
    },

    async listInEnv(
      projectId: string,
      envName: string,
      options: { email?: string; limit: number; offset: number },
    ): Promise<{ data: AppUser[]; total: number }> {
      const filter = options.email ? db`AND lower(email) = lower(${options.email})` : db``;
      const data = await db<AppUser[]>`
        SELECT * FROM app_users
        WHERE project_id = ${projectId} AND env_name = ${envName} ${filter}
        ORDER BY created_at DESC, id DESC
        LIMIT ${options.limit} OFFSET ${options.offset}
      `;
      const [count] = await db<Array<{ total: string }>>`
        SELECT count(*)::text AS total FROM app_users
        WHERE project_id = ${projectId} AND env_name = ${envName} ${filter}
      `;
      return { data, total: Number(count?.total ?? 0) };
    },

    /**
     * Remove an app user. Its sessions, used links and codes go by cascade;
     * pending links for the same address go too (one minted before the
     * address first enrolled carries no app user id), so none can enrol the
     * address again.
     */
    async remove(projectId: string, envName: string, appUserId: string): Promise<AppUser | null> {
      const [row] = await db<AppUser[]>`
        WITH removed AS (
          DELETE FROM app_users
          WHERE project_id = ${projectId} AND env_name = ${envName} AND id = ${appUserId}
          RETURNING *
        ), voided AS (
          DELETE FROM magic_link_wraps w
          USING removed r
          WHERE w.kind = 'app_user'
            AND w.project_id = r.project_id
            AND w.env_name = r.env_name
            AND lower(w.app_email) = lower(r.email)
            AND w.consumed_at IS NULL
        )
        SELECT * FROM removed
      `;
      return row ?? null;
    },

    // ---------------------------------------------------------------- links

    /**
     * Mint a link unless the environment is past a limit. Counting and the
     * insert run under one lock per environment, so parallel requests cannot
     * overrun a limit. A per-address limit counts every link for the address;
     * an environment-wide one counts only links minted for addresses that were
     * not app users then, so a flood of new addresses never locks out existing
     * app users. Returns the seconds until the limit frees, or null when the
     * link was minted.
     */
    async createLinkWithinLimits(
      params: {
        id: string;
        project_id: string;
        env_name: string;
        app_email: string;
        email_hash: string;
        app_user_id: string | null;
        callback_url: string;
        secret_hash: string;
        app_state: string | null;
        expires_at: Date;
      },
      limits: ReadonlyArray<{ count: number; windowMs: number; scope: 'address' | 'environment' }>,
    ): Promise<{ retryAfterSeconds: number } | null> {
      return db.begin(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`app_user_links:${params.project_id}:${params.env_name}`}))`;
        const now = Date.now();
        for (const limit of limits) {
          const since = new Date(now - limit.windowMs);
          const [row] = await tx<Array<{ count: string; oldest: Date | null }>>`
            SELECT count(*)::text AS count, min(created_at) AS oldest
            FROM magic_link_wraps
            WHERE kind = 'app_user'
              AND project_id = ${params.project_id}
              AND env_name = ${params.env_name}
              AND created_at >= ${since}
              ${limit.scope === 'address' ? tx`AND email_hash = ${params.email_hash}` : tx`AND minted_for_new_address`}
          `;
          if (Number(row?.count ?? 0) >= limit.count) {
            const freesAt = (row?.oldest?.getTime() ?? now) + limit.windowMs;
            return { retryAfterSeconds: Math.max(1, Math.ceil((freesAt - now) / 1000)) };
          }
        }
        await tx`
          INSERT INTO magic_link_wraps (
            id, kind, gotrue_action_link, project_id, org_id, email_hash, redirect_to, expires_at,
            env_name, app_email, app_user_id, callback_url, secret_hash, app_state, minted_for_new_address
          )
          VALUES (
            ${params.id}, 'app_user', NULL, ${params.project_id}, NULL, ${params.email_hash}, NULL,
            ${params.expires_at}, ${params.env_name}, ${params.app_email}, ${params.app_user_id},
            ${params.callback_url}, ${params.secret_hash}, ${params.app_state}, ${params.app_user_id === null}
          )
        `;
        return null;
      });
    },

    /**
     * Look at a pending link for the confirmation page. Counts the view
     * (scanner telemetry) and never consumes. A wrong secret is not found.
     */
    async inspectLink(id: string, secretHash: string): Promise<AppUserLinkInspect> {
      const [row] = await db<Array<{
        project_id: string;
        env_name: string;
        app_email: string;
        callback_url: string;
        expires_at: Date;
        consumed_at: Date | null;
        get_count: number;
      }>>`
        UPDATE magic_link_wraps
        SET get_count = get_count + 1, last_get_at = now()
        WHERE id = ${id} AND kind = 'app_user' AND secret_hash = ${secretHash}
        RETURNING project_id, env_name, app_email, callback_url, expires_at, consumed_at, get_count
      `;
      if (!row) return { found: false };
      return {
        found: true,
        project_id: row.project_id,
        env_name: row.env_name,
        app_email: row.app_email,
        callback_url: row.callback_url,
        expires_at: row.expires_at,
        expired: row.expires_at.getTime() <= Date.now(),
        consumed: row.consumed_at !== null,
        get_count: row.get_count,
      };
    },

    /**
     * Confirm a pending link, in one transaction: enrol the address if it is
     * new (refusing past `max`, counted under a lock per environment), mark
     * the link used, and store the hash of its one-time code.
     */
    async confirmLink(params: {
      id: string;
      secret_hash: string;
      new_app_user_id: string;
      max: number | null;
      code_hash: string;
      code_expires_at: Date;
    }): Promise<AppUserLinkConfirmResult> {
      return db.begin(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        const [wrap] = await tx<Array<{
          project_id: string;
          env_name: string;
          app_email: string;
          app_user_id: string | null;
          callback_url: string;
          expires_at: Date;
          consumed_at: Date | null;
          get_count: number;
          created_at: Date;
        }>>`
          SELECT project_id, env_name, app_email, app_user_id, callback_url, expires_at,
                 consumed_at, get_count, created_at
          FROM magic_link_wraps
          WHERE id = ${params.id} AND kind = 'app_user' AND secret_hash = ${params.secret_hash}
          FOR UPDATE
        `;
        if (!wrap) return { status: 'unknown' as const };
        if (wrap.consumed_at) return { status: 'already_consumed' as const };
        if (wrap.expires_at.getTime() <= Date.now()) return { status: 'expired' as const };

        // One enrolment at a time per environment, so `max` holds exactly.
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`app_users:${wrap.project_id}:${wrap.env_name}`}))`;

        let appUser: AppUser | undefined;
        if (wrap.app_user_id) {
          [appUser] = await tx<AppUser[]>`SELECT * FROM app_users WHERE id = ${wrap.app_user_id}`;
        }
        appUser ??= (await tx<AppUser[]>`
          SELECT * FROM app_users
          WHERE project_id = ${wrap.project_id} AND env_name = ${wrap.env_name}
            AND lower(email) = lower(${wrap.app_email})
        `)[0];

        let enrolled = false;
        if (!appUser) {
          if (params.max !== null) {
            const [{ total }] = await tx<Array<{ total: string }>>`
              SELECT count(*)::text AS total FROM app_users
              WHERE project_id = ${wrap.project_id} AND env_name = ${wrap.env_name}
            `;
            if (Number(total) >= params.max) return { status: 'full' as const };
          }
          [appUser] = await tx<AppUser[]>`
            INSERT INTO app_users (id, project_id, env_name, email)
            VALUES (${params.new_app_user_id}, ${wrap.project_id}, ${wrap.env_name}, ${wrap.app_email})
            RETURNING *
          `;
          enrolled = true;
        }

        await tx`
          UPDATE magic_link_wraps
          SET consumed_at = now(), app_user_id = ${appUser.id},
              code_hash = ${params.code_hash}, code_expires_at = ${params.code_expires_at}
          WHERE id = ${params.id}
        `;
        return {
          status: 'ok' as const,
          project_id: wrap.project_id,
          env_name: wrap.env_name,
          app_user: appUser,
          enrolled,
          callback_url: wrap.callback_url,
          get_count: wrap.get_count,
          created_at: wrap.created_at,
        };
      });
    },

    /**
     * Redeem a link's one-time code: once, before it expires, only for the
     * environment that minted it. The app's state is handed back once and
     * cleared. A code for another project or environment is not found and
     * stays unused.
     */
    async redeemCode(codeHash: string, projectId: string, envName: string): Promise<RedeemedAppUserCode | null> {
      const [row] = await db<Array<AppUser & { wrap_id: string; app_state: string | null }>>`
        WITH held AS (
          SELECT id, app_state FROM magic_link_wraps
          WHERE code_hash = ${codeHash} AND kind = 'app_user'
          FOR UPDATE
        ),
        redeemed AS (
          UPDATE magic_link_wraps AS w
          SET code_used_at = now(), app_state = NULL
          FROM held
          WHERE w.id = held.id
            AND w.project_id = ${projectId}
            AND w.env_name = ${envName}
            AND w.code_used_at IS NULL
            AND w.code_expires_at > now()
          RETURNING w.id AS wrap_id, w.app_user_id, held.app_state
        )
        SELECT a.*, r.wrap_id, r.app_state
        FROM redeemed r
        JOIN app_users a ON a.id = r.app_user_id
      `;
      if (!row) return null;
      const { wrap_id, app_state, ...appUser } = row;
      return { wrap_id, app_state, app_user: appUser };
    },

    // ------------------------------------------------------------- sessions

    async createSession(params: { id: string; app_user_id: string; token_hash: string; expires_at: Date }): Promise<AppSession> {
      const [row] = await db<AppSession[]>`
        INSERT INTO app_sessions (id, app_user_id, token_hash, expires_at)
        VALUES (${params.id}, ${params.app_user_id}, ${params.token_hash}, ${params.expires_at})
        RETURNING *
      `;
      return row;
    },

    /** A live session of this project and environment, by its secret's hash. */
    async findLiveSession(tokenHash: string, projectId: string, envName: string): Promise<LiveAppSession | null> {
      const [row] = await db<Array<AppUser & { session_id: string; session_expires_at: Date; session_last_used_at: Date }>>`
        SELECT a.*, s.id AS session_id, s.expires_at AS session_expires_at,
               s.last_used_at AS session_last_used_at
        FROM app_sessions s
        JOIN app_users a ON a.id = s.app_user_id
        WHERE s.token_hash = ${tokenHash}
          AND a.project_id = ${projectId}
          AND a.env_name = ${envName}
          AND s.revoked_at IS NULL
          AND s.expires_at > now()
      `;
      if (!row) return null;
      const { session_id, session_expires_at, session_last_used_at, ...appUser } = row;
      return { session_id, expires_at: session_expires_at, last_used_at: session_last_used_at, app_user: appUser };
    },

    /** Slide a session's expiry; written at most once per `minGapSeconds`. */
    async touchSession(id: string, expiresAt: Date, minGapSeconds: number): Promise<boolean> {
      const result = await db`
        UPDATE app_sessions
        SET last_used_at = now(), expires_at = ${expiresAt}
        WHERE id = ${id}
          AND revoked_at IS NULL
          AND last_used_at < now() - make_interval(secs => ${minGapSeconds})
      `;
      return result.count > 0;
    },

    /** Revoke one session of this project and environment, by its secret's hash. */
    async revokeSession(tokenHash: string, projectId: string, envName: string): Promise<{ session_id: string; app_user_id: string } | null> {
      const [row] = await db<Array<{ session_id: string; app_user_id: string }>>`
        UPDATE app_sessions AS s
        SET revoked_at = now()
        FROM app_users a
        WHERE a.id = s.app_user_id
          AND s.token_hash = ${tokenHash}
          AND a.project_id = ${projectId}
          AND a.env_name = ${envName}
          AND s.revoked_at IS NULL
        RETURNING s.id AS session_id, s.app_user_id
      `;
      return row ?? null;
    },

    async recordSignIn(appUserId: string): Promise<void> {
      await db`UPDATE app_users SET last_sign_in_at = now() WHERE id = ${appUserId}`;
    },

    /** Delete sessions that expired or were revoked before the cutoff. */
    async pruneSessions(cutoff: Date): Promise<number> {
      const result = await db`
        DELETE FROM app_sessions
        WHERE expires_at < ${cutoff}
           OR (revoked_at IS NOT NULL AND revoked_at < ${cutoff})
      `;
      return result.count;
    },
  };
}
