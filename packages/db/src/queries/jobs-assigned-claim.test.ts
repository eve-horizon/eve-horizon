/**
 * Assigned agent jobs the orchestrator may claim: those in `ready`, and those
 * left `active` with a pending attempt (a rejected review's retry). A running
 * job is not claimable, so it is not listed: a claim pass would otherwise walk
 * every running job before it reached a new one, and `claimNextAssignedJob`
 * (which takes the first) would find nothing. Runs against a migrated
 * database.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import postgres from 'postgres';
import { jobQueries } from './jobs.js';
import type { Db } from '../client.js';

const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

if (!testDbUrl) {
  throw new Error('TEST_DATABASE_URL or DATABASE_URL environment variable is required for tests');
}

const suffix = Math.random().toString(36).slice(2, 6);
const org = `org_acme${suffix}`;
const project = `proj_shop${suffix}`;
const slug = `shop${suffix}`;
let counter = 0;

describe('assigned agent jobs to claim', () => {
  let db: Db;

  async function job(phase: string, attempt: 'running' | 'pending' | null, createdAt: string): Promise<string> {
    const id = `${slug}-${String(++counter).padStart(8, '0')}`;
    await db`
      INSERT INTO jobs (id, project_id, title, description, phase, assignee, execution_type, created_at)
      VALUES (${id}, ${project}, 'restock', 'restock the shelves', ${phase}, 'orchestrator', 'agent', ${createdAt})
    `;
    if (attempt) {
      await db`
        INSERT INTO job_attempts (job_id, attempt_number, status, trigger_type, agent_id, started_at)
        VALUES (${id}, 1, ${attempt}, 'manual', 'orchestrator', NOW())
      `;
    }
    return id;
  }

  beforeAll(async () => {
    db = postgres(testDbUrl!, { max: 2 }) as unknown as Db;
    await db`INSERT INTO orgs (id, name, slug) VALUES (${org}, ${org}, ${`acme${suffix}`})`;
    await db`
      INSERT INTO projects (id, org_id, name, slug, repo_url)
      VALUES (${project}, ${org}, ${project}, ${slug}, 'https://eve.example/shop.git')
    `;
  });

  afterAll(async () => {
    await db`DELETE FROM job_attempts WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ${project})`;
    await db`DELETE FROM jobs WHERE project_id = ${project}`;
    await db`DELETE FROM projects WHERE id = ${project}`;
    await db`DELETE FROM orgs WHERE id = ${org}`;
    await db.end({ timeout: 1 });
  });

  it('lists ready and pending-retry jobs, oldest first, and leaves running ones out', async () => {
    const running = await job('active', 'running', '2026-11-30T10:00:00Z');
    const retry = await job('active', 'pending', '2026-11-30T10:01:00Z');
    const ready = await job('ready', null, '2026-11-30T10:02:00Z');

    const listed = (await jobQueries(db).getReadyAssignedJobs(project, { limit: 10 })).map((j) => j.id);
    expect(listed).toEqual([retry, ready]);
    expect(listed).not.toContain(running);

    // The first candidate is claimable, so claiming the next assigned job succeeds.
    const claimed = await jobQueries(db).claimNextAssignedJob(project);
    expect(claimed?.job.id).toBe(retry);
  });
});
