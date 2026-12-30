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
 * The setting lives on the tenant's server and what Eve knows of it in Eve's
 * own database, so no transaction covers both. The row says `full` before the
 * setting is made (`claim`), is held so while it is committed (`hold`), and no
 * longer says so only after it is lifted: a look cut short at any point
 * leaves a row that the next one puts right.
 *
 * These helpers run as the platform login on the server's admin database.
 * They need no superuser: that login is a member of the tenant owner. To see
 * a declared role's sessions and end them PostgreSQL asks for membership of
 * that role too, which it takes for each look and gives back.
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
  /** A look at an earlier row changed the setting, so it is Eve's whatever this row says. */
  settingIsEves?: boolean;
}

export interface ManagedDbStorageReading {
  usedBytes: number;
  state: ManagedDbStorageState;
  writesChangedAt: Date | null;
  /** The database's read-only default is Eve's to change. */
  settingIsEves: boolean;
  /** Writes had been stopped before this look, whether or not anyone was told. */
  wereStopped: boolean;
  /** Sessions ended by this look. */
  ended: number;
}

/** The tenant's row in Eve's own database, as this look read it. Each is false when it has moved since. */
export interface ManagedDbStorageRow {
  /** Make it say `full`. */
  claim(usedBytes: number): Promise<boolean>;
  /** Keep it from changing until `done`. */
  hold(done: Promise<void>): Promise<boolean>;
}

/** A busy session shows as neither idle nor writing for an instant, so look a few times. */
const SESSION_LOOKS = 5;
const SESSION_LOOK_PAUSE_MS = 100;

/** Another transaction may hold a lock on the database's settings for as long as it is open. */
const LOCK_TIMEOUT = '2s';

/** Run `work` in one transaction that gives up (SQLSTATE 55P03) rather than wait longer than a moment for a lock. */
export async function withLockTimeout<T>(sql: Db, work: (tx: Db) => Promise<T>): Promise<T> {
  return sql.begin(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await tx.unsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    return work(tx);
  }) as Promise<T>;
}

/**
 * Measure a tenant database and bring it in line with its size: writes
 * stopped at it, let back below it. Null when there is no such database, and
 * `moved` when the row has moved and nothing was done: look again. Safe to
 * repeat, and what an earlier look left half done is finished: the server's
 * own setting is read each time, not remembered.
 */
export async function holdManagedDbStorage(
  adminSql: Db,
  target: ManagedDbStorageTarget,
  row: ManagedDbStorageRow,
): Promise<ManagedDbStorageReading | 'moved' | null> {
  const [found] = await adminSql<{ used_bytes: string; read_only: boolean; now: string }[]>`
    SELECT pg_catalog.pg_database_size(d.oid) AS used_bytes,
           EXISTS (
             SELECT 1 FROM pg_catalog.pg_db_role_setting s
             WHERE s.setdatabase = d.oid AND s.setrole = 0
               AND 'default_transaction_read_only=on' = ANY (s.setconfig)
           ) AS read_only,
           ${adminSql.unsafe(SERVER_TIME)} AS now
    FROM pg_catalog.pg_database d
    WHERE d.datname = ${target.db_name}
  `;
  if (!found) return null;

  const usedBytes = Number(found.used_bytes);
  const previous = target.storage_measured_at === null ? null : target.storage_state;
  const state = managedDbStorageState(usedBytes, target.storage_gb, previous);
  const stopped = state === 'full';
  const wasFull = target.storage_state === 'full';
  // A row may say full of a database whose setting could not be made.
  const wereStopped = wasFull && (found.read_only || target.storage_writes_changed_at !== null);
  // A database with no size is its owner's to make read-only, unless Eve did.
  const settingIsEves = target.storage_gb !== null || wasFull || target.settingIsEves === true;

  if (stopped && !wasFull && !(await row.claim(usedBytes))) return 'moved';

  // Writes were let back at the time an `ok` row holds, which says nothing of when they stopped.
  let writesChangedAt = stopped && !wasFull ? null : target.storage_writes_changed_at;
  if (settingIsEves && (found.read_only !== stopped || wereStopped !== stopped || (stopped && !writesChangedAt))) {
    if (found.read_only !== stopped && !(await setWrites(adminSql, target.db_name, stopped, row))) return 'moved';
    writesChangedAt = await serverTime(adminSql);
  } else if (writesChangedAt && writesChangedAt.getTime() > Number(found.now)) {
    // The server's clock has gone back (another machine, say): against a time
    // still to come every session is an older one, and each would be ended.
    writesChangedAt = new Date(Number(found.now));
  }

  let ended = 0;
  if (writesChangedAt) {
    const sessions = await endOlderSessions(adminSql, target, writesChangedAt, stopped);
    ended = sessions.ended;
    if (sessions.left === 0 && !stopped) writesChangedAt = null;
  }
  return { usedBytes, state, writesChangedAt, settingIsEves, wereStopped, ended };
}

const ROW_MOVED = new Error('the row has moved');

/**
 * Stop a database's writes or let them back. They are stopped only while the
 * row is held as it was read: a size taken away meanwhile would leave a
 * setting that nothing says is Eve's. The row is held for the commit alone,
 * after any wait for the database's own lock.
 */
async function setWrites(adminSql: Db, dbName: string, stopped: boolean, row: ManagedDbStorageRow): Promise<boolean> {
  const change = stopped ? 'SET default_transaction_read_only = on' : 'RESET default_transaction_read_only';
  let letGo = () => {};
  const done = new Promise<void>((resolve) => { letGo = resolve; });
  try {
    await withLockTimeout(adminSql, async (tx) => {
      await tx.unsafe(`ALTER DATABASE ${quotePostgresIdentifier(dbName)} ${change}`);
      if (stopped && !(await row.hold(done))) throw ROW_MOVED;
    });
    return true;
  } catch (error) {
    if (error !== ROW_MOVED) throw error;
    return false;
  } finally {
    letGo();
  }
}

/** The server's clock in milliseconds, one on: a Date keeps no more, and must not fall before a change just made. */
const SERVER_TIME =
  "((pg_catalog.extract('epoch', pg_catalog.clock_timestamp()) * 1000)::pg_catalog.int8 + 1)::pg_catalog.text";

async function serverTime(adminSql: Db): Promise<Date> {
  const [row] = await adminSql.unsafe<{ now: string }[]>(`SELECT ${SERVER_TIME} AS now`);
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
  const ended = new Set<number>();
  let left = 0;
  for (let look = 1; look <= SESSION_LOOKS; look++) {
    left = 0;
    // A transaction for each look: within one, the server shows its sessions as they first were.
    const sessions = await asMemberOf(adminSql, target.logins, async (tx) => {
      const found: { pid: number; ended: boolean }[] = [];
      for (const login of target.logins) {
        found.push(...await tx<{ pid: number; ended: boolean }[]>`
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
        `);
      }
      return found;
    });
    for (const session of sessions) {
      if (session.ended) ended.add(session.pid);
      else left++;
    }
    if (left === 0) break;
    if (look < SESSION_LOOKS) await new Promise((resolve) => setTimeout(resolve, SESSION_LOOK_PAUSE_MS));
  }
  return { ended: ended.size, left };
}

/**
 * Run `work` with the platform login a member of these logins, and roll that
 * back: the login needs a role's rights to end its sessions, and is not to
 * keep them. Telling a session to end is not undone by the rollback.
 */
async function asMemberOf<T>(adminSql: Db, logins: string[], work: (tx: Db) => Promise<T>): Promise<T> {
  let outcome: { value: T } | undefined;
  const rollBack = new Error('rolled back on purpose');
  try {
    await withLockTimeout(adminSql, async (tx) => {
      for (const login of logins) {
        const [role] = await tx<{ member: boolean }[]>`
          SELECT pg_catalog.pg_has_role(CURRENT_USER, r.oid, 'USAGE') AS member
          FROM pg_catalog.pg_roles r WHERE r.rolname = ${login}
        `;
        if (role && !role.member) await tx.unsafe(`GRANT ${quotePostgresIdentifier(login)} TO CURRENT_USER`);
      }
      outcome = { value: await work(tx) };
      throw rollBack;
    });
  } catch (error) {
    if (error !== rollBack) throw error;
  }
  return outcome!.value;
}
