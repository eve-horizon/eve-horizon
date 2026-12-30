/**
 * Holding a tenant database to its size. PostgreSQL has no quota for a
 * database, so Eve measures it and, at its size, makes its sessions read-only
 * by default: `ALTER DATABASE ... SET default_transaction_read_only = on`.
 * That covers the owner and every declared role at once, those made later
 * too, and changes none of the tenant's own grants. Reading goes on, and
 * whoever means to write (to clear space, say) opens a transaction READ WRITE.
 *
 * It is a default and not a wall. Any login may override it for its own
 * session, and the owner may take it off the database, until the next look
 * puts it back. PostgreSQL gives no one but a superuser anything firmer that
 * leaves reading, and the owner's right to clear space, in place.
 *
 * A session reads its defaults once, when it starts, so sessions older than
 * the change (a connection pool's, say) are ended when they are between
 * transactions, and at once when they are writing as the database fills.
 *
 * These helpers run as the platform login on the server's admin database.
 * They need no superuser: that login is a member of the tenant owner, and is
 * made one of each declared role, which PostgreSQL asks for to see a role's
 * sessions and to end them.
 */

import {
  MANAGED_DB_EVE_SESSION,
  managedDbStorageState,
  quotePostgresIdentifier,
  type ManagedDbStorageState,
} from '@eve/shared';
import type { Db } from './client.js';

export interface ManagedDbStorageTarget {
  db_name: string;
  /** The declared size; null for a database that is only measured. */
  storage_gb: number | null;
  /** The state last recorded, and when the present size was last measured against (null: not yet). */
  storage_state: ManagedDbStorageState;
  storage_measured_at: Date | null;
  /** The server's time when writes were last stopped or let back; null once no older session is left. */
  storage_writes_changed_at: Date | null;
  /** The tenant's logins: its owner and declared roles. */
  logins: string[];
}

export interface ManagedDbStorageReading {
  usedBytes: number;
  state: ManagedDbStorageState;
  writesChangedAt: Date | null;
  /** Sessions ended by this look. */
  ended: number;
}

/** A busy session shows as neither idle nor writing for an instant, so look a few times. */
const SESSION_LOOKS = 5;
const SESSION_LOOK_PAUSE_MS = 100;

/**
 * Measure a tenant database and bring it in line with its size: writes
 * stopped at it, let back below it. Null when there is no such database.
 * Safe to repeat, and what an earlier run left half done is finished: the
 * server's own setting is read each time, not remembered.
 */
export async function holdManagedDbStorage(
  adminSql: Db,
  target: ManagedDbStorageTarget,
): Promise<ManagedDbStorageReading | null> {
  const [found] = await adminSql<{ used_bytes: string; read_only: boolean }[]>`
    SELECT pg_catalog.pg_database_size(d.oid) AS used_bytes,
           EXISTS (
             SELECT 1 FROM pg_catalog.pg_db_role_setting s
             WHERE s.setdatabase = d.oid AND s.setrole = 0
               AND 'default_transaction_read_only=on' = ANY (s.setconfig)
           ) AS read_only
    FROM pg_catalog.pg_database d
    WHERE d.datname = ${target.db_name}
  `;
  if (!found) return null;

  const usedBytes = Number(found.used_bytes);
  const previous = target.storage_measured_at === null ? null : target.storage_state;
  const state = managedDbStorageState(usedBytes, target.storage_gb, previous);
  const stopped = state === 'full';
  let writesChangedAt = target.storage_writes_changed_at;

  // A database with no size is its owner's to make read-only, unless Eve did.
  const held = target.storage_gb !== null || target.storage_state === 'full';
  if (held && (found.read_only !== stopped || (target.storage_state === 'full') !== stopped)) {
    if (found.read_only !== stopped) await setWrites(adminSql, target.db_name, stopped);
    writesChangedAt = await serverTime(adminSql);
  }

  let ended = 0;
  if (writesChangedAt) {
    const sessions = await endOlderSessions(adminSql, target, writesChangedAt, stopped);
    ended = sessions.ended;
    if (sessions.left === 0 && !stopped) writesChangedAt = null;
  }
  return { usedBytes, state, writesChangedAt, ended };
}

async function setWrites(adminSql: Db, dbName: string, stopped: boolean): Promise<void> {
  const change = stopped ? 'SET default_transaction_read_only = on' : 'RESET default_transaction_read_only';
  await adminSql.unsafe(`ALTER DATABASE ${quotePostgresIdentifier(dbName)} ${change}`);
}

/** The server's clock, a millisecond on: a Date keeps no more, and must not fall before the change just made. */
async function serverTime(adminSql: Db): Promise<Date> {
  const [row] = await adminSql<{ now: string }[]>`
    SELECT ((pg_catalog.extract('epoch', pg_catalog.clock_timestamp()) * 1000)::pg_catalog.int8 + 1)::pg_catalog.text AS now
  `;
  return new Date(Number(row.now));
}

/**
 * End the tenant's sessions that began before `changedAt` and still follow
 * the setting of then: those between transactions, and, when writes have just
 * stopped, those writing. One that is reading is left to finish and found
 * again by a later look, as `left` counts. Eve's own work is left alone.
 */
async function endOlderSessions(
  adminSql: Db,
  target: Pick<ManagedDbStorageTarget, 'db_name' | 'logins'>,
  changedAt: Date,
  stopped: boolean,
): Promise<{ ended: number; left: number }> {
  for (const login of target.logins) {
    const [role] = await adminSql<{ member: boolean }[]>`
      SELECT pg_catalog.pg_has_role(CURRENT_USER, r.oid, 'USAGE') AS member
      FROM pg_catalog.pg_roles r WHERE r.rolname = ${login}
    `;
    if (role && !role.member) await adminSql.unsafe(`GRANT ${quotePostgresIdentifier(login)} TO CURRENT_USER`);
  }

  const ended = new Set<number>();
  let left = 0;
  for (let look = 1; look <= SESSION_LOOKS; look++) {
    left = 0;
    for (const login of target.logins) {
      const sessions = await adminSql<{ pid: number; ended: boolean }[]>`
        SELECT a.pid, CASE
                 WHEN a.state = 'idle' OR (${stopped} AND a.backend_xid IS NOT NULL)
                 THEN pg_catalog.pg_terminate_backend(a.pid)
                 ELSE false
               END AS ended
        FROM pg_catalog.pg_stat_activity a
        WHERE a.datname = ${target.db_name}
          AND a.usename = ${login}
          AND a.application_name <> ${MANAGED_DB_EVE_SESSION}
          AND a.backend_start < ${changedAt}
      `;
      for (const session of sessions) {
        if (session.ended) ended.add(session.pid);
        else left++;
      }
    }
    if (left === 0) break;
    if (look < SESSION_LOOKS) await new Promise((resolve) => setTimeout(resolve, SESSION_LOOK_PAUSE_MS));
  }
  return { ended: ended.size, left };
}
