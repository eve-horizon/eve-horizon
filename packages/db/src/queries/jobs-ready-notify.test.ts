/**
 * A job that becomes claimable sends NOTIFY eve_job_ready with its id, so
 * the orchestrator claims it without waiting for its next poll (migration
 * 00125). Runs against a migrated database. Each case ends with a marker
 * notification sent after the case's writes commit: Postgres delivers
 * notifications in commit order, so once the marker arrives every
 * notification the writes sent has arrived too, and an empty list means
 * none was sent.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import postgres from 'postgres';
import type { Db } from '../client.js';

const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

if (!testDbUrl) {
  throw new Error('TEST_DATABASE_URL or DATABASE_URL environment variable is required for tests');
}

const CHANNEL = 'eve_job_ready';
const suffix = Math.random().toString(36).slice(2, 6);
const org = `org_acme${suffix}`;
const project = `proj_shop${suffix}`;
const slug = `shop${suffix}`;
let counter = 0;
let markers = 0;

describe('job ready notifications', () => {
  let db: Db;
  let listener: Db;
  let unlisten: () => Promise<void>;
  let received: string[] = [];
  let markerSeen: ((payload: string) => void) | undefined;

  function nextId(): string {
    return `${slug}-${String(++counter).padStart(8, '0')}`;
  }

  async function insertJob(phase: string, deferUntil: Date | null = null): Promise<string> {
    const id = nextId();
    await db`
      INSERT INTO jobs (id, project_id, title, description, phase, defer_until)
      VALUES (${id}, ${project}, 'restock', 'restock the shelves', ${phase}, ${deferUntil})
    `;
    return id;
  }

  async function blocks(blocker: string, dependent: string, type = 'waits_for'): Promise<void> {
    await db`
      INSERT INTO job_relations (job_id, related_job_id, relation_type)
      VALUES (${dependent}, ${blocker}, ${type})
    `;
  }

  /** Resolves once every notification committed so far has arrived. */
  async function drain(): Promise<void> {
    const marker = `marker-${suffix}-${++markers}`;
    const arrived = new Promise<void>((resolve) => {
      markerSeen = (payload) => {
        if (payload === marker) resolve();
      };
    });
    await db`SELECT pg_notify(${CHANNEL}, ${marker})`;
    await arrived;
  }

  /** The job ids this suite's jobs sent while `writes` ran. */
  async function notifiedBy(writes: () => Promise<unknown>): Promise<string[]> {
    await drain();
    received = [];
    await writes();
    await drain();
    return received.filter((payload) => payload.startsWith(`${slug}-`));
  }

  beforeAll(async () => {
    db = postgres(testDbUrl!, { max: 2 }) as unknown as Db;
    listener = postgres(testDbUrl!, { max: 1 }) as unknown as Db;
    await db`INSERT INTO orgs (id, name, slug) VALUES (${org}, ${org}, ${`acme${suffix}`})`;
    await db`
      INSERT INTO projects (id, org_id, name, slug, repo_url)
      VALUES (${project}, ${org}, ${project}, ${slug}, 'https://eve.example/shop.git')
    `;
    const subscription = await listener.listen(CHANNEL, (payload) => {
      received.push(payload);
      markerSeen?.(payload);
    });
    unlisten = subscription.unlisten;
  });

  afterAll(async () => {
    await unlisten();
    await db`DELETE FROM jobs WHERE project_id = ${project}`;
    await db`DELETE FROM projects WHERE id = ${project}`;
    await db`DELETE FROM orgs WHERE id = ${org}`;
    await db.end({ timeout: 1 });
    await listener.end({ timeout: 1 });
  });

  it('sends the id of a job inserted ready', async () => {
    let id = '';
    const sent = await notifiedBy(async () => {
      id = await insertJob('ready');
    });

    expect(sent).toEqual([id]);
  });

  it('sends nothing for a job inserted in backlog, then its id once it moves to ready', async () => {
    let id = '';
    expect(await notifiedBy(async () => {
      id = await insertJob('backlog');
    })).toEqual([]);

    const sent = await notifiedBy(() => db`UPDATE jobs SET phase = 'ready' WHERE id = ${id}`);

    expect(sent).toEqual([id]);
  });

  it('sends the id of a job released from active back to ready', async () => {
    const id = await insertJob('active');

    const sent = await notifiedBy(() => db`UPDATE jobs SET phase = 'ready', assignee = NULL WHERE id = ${id}`);

    expect(sent).toEqual([id]);
  });

  it('sends nothing for a ready job deferred into the future, then its id once the deferral is cleared', async () => {
    const later = new Date(Date.now() + 60 * 60 * 1000);
    let id = '';
    expect(await notifiedBy(async () => {
      id = await insertJob('ready', later);
    })).toEqual([]);

    const sent = await notifiedBy(() => db`UPDATE jobs SET defer_until = NULL WHERE id = ${id}`);

    expect(sent).toEqual([id]);
  });

  it('sends nothing for a requeue to ready with a backoff', async () => {
    const id = await insertJob('active');
    const later = new Date(Date.now() + 60 * 60 * 1000);

    const sent = await notifiedBy(() => db`UPDATE jobs SET phase = 'ready', defer_until = ${later} WHERE id = ${id}`);

    expect(sent).toEqual([]);
  });

  it('sends nothing when a ready job is claimed or changed in place', async () => {
    const id = await insertJob('ready');

    const sent = await notifiedBy(async () => {
      await db`UPDATE jobs SET phase = 'ready', title = 'restock again' WHERE id = ${id}`;
      await db`UPDATE jobs SET phase = 'active', assignee = 'orchestrator' WHERE id = ${id}`;
    });

    expect(sent).toEqual([]);
  });

  it('sends nothing for a ready job inserted in a transaction that rolls back', async () => {
    const id = nextId();

    const sent = await notifiedBy(async () => {
      await db.begin(async (tx) => {
        await (tx as unknown as Db)`
          INSERT INTO jobs (id, project_id, title, description, phase)
          VALUES (${id}, ${project}, 'restock', 'restock the shelves', 'ready')
        `;
        throw new Error('roll back');
      }).catch(() => undefined);
    });

    expect(sent).toEqual([]);
  });

  it('sends the ids of the ready jobs a job was blocking once it is done', async () => {
    const blocker = await insertJob('active');
    const waiting = await insertJob('ready');
    const blocked = await insertJob('ready');
    const parked = await insertJob('backlog');
    const unrelated = await insertJob('ready');
    await blocks(blocker, waiting, 'waits_for');
    await blocks(blocker, blocked, 'blocks');
    await blocks(blocker, parked, 'waits_for');
    await blocks(blocker, unrelated, 'related');

    const sent = await notifiedBy(() => db`UPDATE jobs SET phase = 'done' WHERE id = ${blocker}`);

    expect([...sent].sort()).toEqual([waiting, blocked].sort());
  });

  it('sends the id of a ready job whose blocker is cancelled', async () => {
    const blocker = await insertJob('ready');
    const dependent = await insertJob('ready');
    await blocks(blocker, dependent, 'conditional_blocks');

    const sent = await notifiedBy(() => db`UPDATE jobs SET phase = 'cancelled' WHERE id = ${blocker}`);

    expect(sent).toEqual([dependent]);
  });

  it('sends nothing more when a closed job is closed again', async () => {
    const blocker = await insertJob('done');
    const dependent = await insertJob('ready');
    await blocks(blocker, dependent);

    const sent = await notifiedBy(() => db`UPDATE jobs SET phase = 'cancelled' WHERE id = ${blocker}`);

    expect(sent).toEqual([]);
  });
});
