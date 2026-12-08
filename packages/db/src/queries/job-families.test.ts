/**
 * Job families (migration 00127, rule jobs.family_scope): the database gives
 * every job a family on insert, and the family queries say what a job token
 * reaches. Runs against a migrated database.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import postgres from 'postgres';
import type { Db } from '../client.js';
import { jobQueries } from './jobs.js';
import { pipelineRunQueries } from './pipeline-runs.js';

const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

if (!testDbUrl) {
  throw new Error('TEST_DATABASE_URL or DATABASE_URL environment variable is required for tests');
}

const suffix = Math.random().toString(36).slice(2, 6);
const org = `org_acme${suffix}`;
const project = `proj_shop${suffix}`;
const slug = `shop${suffix}`;
const run = `prun_restock${suffix}`;
const otherRun = `prun_audit${suffix}`;
let counter = 0;

describe('job families', () => {
  let db: Db;
  let jobs: ReturnType<typeof jobQueries>;

  function rootId(): string {
    return `${slug}-${String(++counter).padStart(8, '0')}`;
  }

  async function insertJob(row: {
    id?: string;
    parent?: string;
    createdBy?: string;
    runId?: string;
    phase?: string;
    familyId?: string;
  } = {}): Promise<{ id: string; family_id: string }> {
    const id = row.id ?? (row.parent ? `${row.parent}.${++counter}` : rootId());
    const [inserted] = await db<{ id: string; family_id: string }[]>`
      INSERT INTO jobs (id, project_id, parent_id, depth, title, description, phase, run_id, created_by_job_id, family_id)
      VALUES (
        ${id}, ${project}, ${row.parent ?? null}, ${row.parent ? row.parent.split('.').length : 0},
        'restock', 'restock the shelves', ${row.phase ?? 'done'}, ${row.runId ?? null},
        ${row.createdBy ?? null}, ${row.familyId ?? null}
      )
      RETURNING id, family_id
    `;
    return inserted;
  }

  async function link(dependent: string, upstream: string): Promise<void> {
    await db`
      INSERT INTO job_relations (job_id, related_job_id, relation_type)
      VALUES (${dependent}, ${upstream}, 'blocks')
    `;
  }

  async function reach(reader: string, ...ids: string[]) {
    const rows = await jobs.reachFrom(reader, ids);
    return Object.fromEntries(rows.map((row) => [row.id, { kin: row.kin, linked: row.linked }]));
  }

  beforeAll(async () => {
    db = postgres(testDbUrl!, { max: 2 }) as unknown as Db;
    jobs = jobQueries(db);
    await db`INSERT INTO orgs (id, name, slug) VALUES (${org}, ${org}, ${`acme${suffix}`})`;
    await db`
      INSERT INTO projects (id, org_id, name, slug, repo_url)
      VALUES (${project}, ${org}, ${project}, ${slug}, 'https://eve.example/shop.git')
    `;
    await db`INSERT INTO pipeline_runs (id, project_id, pipeline_name) VALUES (${run}, ${project}, 'restock')`;
    await db`INSERT INTO pipeline_runs (id, project_id, pipeline_name) VALUES (${otherRun}, ${project}, 'audit')`;
  });

  afterAll(async () => {
    await db`DELETE FROM jobs WHERE project_id = ${project}`;
    await db`DELETE FROM batch_jobs WHERE project_id = ${project}`;
    await db`DELETE FROM pipeline_runs WHERE project_id = ${project}`;
    await db`DELETE FROM projects WHERE id = ${project}`;
    await db`DELETE FROM orgs WHERE id = ${org}`;
    await db.end({ timeout: 1 });
  });

  describe('on insert', () => {
    it('starts a family for a root job, and puts its children and grandchildren in it', async () => {
      const root = await insertJob();
      const child = await insertJob({ parent: root.id });
      const grandchild = await insertJob({ parent: child.id });
      expect(root.family_id).toBe(root.id);
      expect(child.family_id).toBe(root.id);
      expect(grandchild.family_id).toBe(root.id);
    });

    it('puts a job a job created in its creator\'s family, and records the creator', async () => {
      const creator = await insertJob();
      const creatorChild = await insertJob({ parent: creator.id });
      const created = await insertJob({ createdBy: creatorChild.id });
      expect(created.family_id).toBe(creator.id);
      const [row] = await db<{ created_by_job_id: string }[]>`SELECT created_by_job_id FROM jobs WHERE id = ${created.id}`;
      expect(row.created_by_job_id).toBe(creatorChild.id);
    });

    it('lets the parent decide over the creator', async () => {
      const parent = await insertJob();
      const creator = await insertJob();
      const child = await insertJob({ parent: parent.id, createdBy: creator.id });
      expect(child.family_id).toBe(parent.id);
    });

    it('puts the steps of a pipeline run in the run\'s family, unless a job created them', async () => {
      const step = await insertJob({ runId: run });
      const stepChild = await insertJob({ parent: step.id });
      expect(step.family_id).toBe(run);
      expect(stepChild.family_id).toBe(run);
      const creator = await insertJob();
      const created = await insertJob({ runId: otherRun, createdBy: creator.id });
      expect(created.family_id).toBe(creator.id);
    });

    it('replaces a family given with the row', async () => {
      const victim = await insertJob();
      const forged = await insertJob({ familyId: victim.family_id });
      expect(forged.family_id).toBe(forged.id);
    });
  });

  describe('reachFrom', () => {
    it('finds kin in the reader\'s family, whatever their place in its tree', async () => {
      const root = await insertJob();
      const a = await insertJob({ parent: root.id });
      const b = await insertJob({ parent: root.id });
      const created = await insertJob({ createdBy: a.id });
      expect(await reach(a.id, root.id, b.id, created.id)).toEqual({
        [root.id]: { kin: true, linked: false },
        [b.id]: { kin: true, linked: false },
        [created.id]: { kin: true, linked: false },
      });
    });

    it('finds a job linked to the family by a dependency, in either direction', async () => {
      const reader = await insertJob();
      const readerChild = await insertJob({ parent: reader.id });
      const upstream = await insertJob();
      const downstream = await insertJob();
      await link(readerChild.id, upstream.id);
      await link(downstream.id, reader.id);
      expect(await reach(reader.id, upstream.id, downstream.id)).toEqual({
        [upstream.id]: { kin: false, linked: true },
        [downstream.id]: { kin: false, linked: true },
      });
    });

    it('does not reach another family, nor what that family links to', async () => {
      const reader = await insertJob();
      const other = await insertJob();
      const otherUpstream = await insertJob();
      await link(other.id, otherUpstream.id);
      expect(await reach(reader.id, other.id, otherUpstream.id)).toEqual({
        [other.id]: { kin: false, linked: false },
        [otherUpstream.id]: { kin: false, linked: false },
      });
    });

    it('leaves out jobs that do not exist, and a reader that does not exist reaches nothing', async () => {
      const job = await insertJob();
      expect(await jobs.reachFrom(job.id, [`${slug}-missing`])).toEqual([]);
      expect(await reach(`${slug}-missing`, job.id)).toEqual({ [job.id]: { kin: false, linked: false } });
      expect(await jobs.reachFrom(job.id, [])).toEqual([]);
    });
  });

  describe('runReachedFrom', () => {
    it('is true for the reader\'s own run, false for another, and null for no run', async () => {
      const step = await insertJob({ runId: run });
      const outsider = await insertJob();
      expect(await jobs.runReachedFrom(step.id, run)).toBe(true);
      expect(await jobs.runReachedFrom(outsider.id, run)).toBe(false);
      expect(await jobs.runReachedFrom(step.id, `prun_missing${suffix}`)).toBeNull();
    });
  });

  describe('pipeline runs and batches', () => {
    it('lists a pipeline\'s runs for one family, by their steps', async () => {
      const runs = pipelineRunQueries(db);
      const creator = await insertJob();
      const ownRun = `prun_own${suffix}`;
      const otherStockRun = `prun_oth${suffix}`;
      const emptyRun = `prun_emp${suffix}`;
      for (const id of [ownRun, otherStockRun, emptyRun]) {
        await db`INSERT INTO pipeline_runs (id, project_id, pipeline_name) VALUES (${id}, ${project}, 'stock')`;
      }
      await insertJob({ runId: ownRun, createdBy: creator.id });
      await insertJob({ runId: otherStockRun });

      const own = await runs.listRuns({ project_id: project, pipeline_name: 'stock', family_id: creator.family_id });
      expect(own.map((r) => r.id)).toEqual([ownRun]);
      const whole = await runs.listRuns({ project_id: project, pipeline_name: 'stock', limit: 10 });
      expect(Object.fromEntries(whole.map((r) => [r.id, r.family_id]))).toEqual({
        [ownRun]: creator.family_id,
        [otherStockRun]: otherStockRun,
        [emptyRun]: null,
      });
    });

    it('lists a run for every family one of its steps is in, and names its first step\'s family', async () => {
      const runs = pipelineRunQueries(db);
      const creator = await insertJob();
      const mixedRun = `prun_mix${suffix}`;
      await db`INSERT INTO pipeline_runs (id, project_id, pipeline_name) VALUES (${mixedRun}, ${project}, 'mixed')`;
      await insertJob({ runId: mixedRun, createdBy: creator.id });
      // A step added later by someone else (a person's rerun) is in the run's own family.
      await db`SELECT pg_sleep(0.01)`;
      await insertJob({ runId: mixedRun });
      for (const familyId of [creator.family_id, mixedRun]) {
        const listed = await runs.listRuns({ project_id: project, pipeline_name: 'mixed', family_id: familyId });
        expect(listed.map((r) => r.id)).toEqual([mixedRun]);
        expect(listed[0].family_id).toBe(creator.family_id);
      }
      expect(await jobs.runReachedFrom(creator.id, mixedRun)).toBe(true);
    });

    it('finds an active run by dedupe key in its own project only', async () => {
      const runs = pipelineRunQueries(db);
      const keyed = `prun_key${suffix}`;
      await db`
        INSERT INTO pipeline_runs (id, project_id, pipeline_name, status, dedupe_key)
        VALUES (${keyed}, ${project}, 'stock', 'running', ${`pr:shop:${suffix}`})
      `;
      expect((await runs.findActiveRunByDedupeKey(`pr:shop:${suffix}`, project))?.id).toBe(keyed);
      expect(await runs.findActiveRunByDedupeKey(`pr:shop:${suffix}`, `proj_elsewhere${suffix}`)).toBeNull();
    });

    it('finds a job of a batch by its idempotency key', async () => {
      const batch = `batch_${suffix}`;
      await db`INSERT INTO batch_jobs (id, project_id, idempotency_key) VALUES (${batch}, ${project}, 'restock-mon')`;
      const node = await insertJob();
      await db`UPDATE jobs SET batch_id = ${batch} WHERE id = ${node.id}`;
      expect(await jobs.jobOfBatch(project, 'restock-mon')).toBe(node.id);
      expect(await jobs.jobOfBatch(project, 'audit-mon')).toBeNull();
    });
  });

  describe('lists cut to a family', () => {
    it('cut in SQL, so a page holds the family\'s jobs only and stays full', async () => {
      const family = await insertJob({ phase: 'ready' });
      const kin = await insertJob({ parent: family.id, phase: 'ready' });
      const stranger = await insertJob({ phase: 'ready' });
      const blocker = await insertJob({ phase: 'ready' });
      await link(kin.id, blocker.id);
      await link(stranger.id, blocker.id);

      const listed = await jobs.list(project, { familyId: family.id, limit: 1 });
      expect(listed.map((job) => job.id)).toEqual([kin.id]);
      const whole = await jobs.list(project, { limit: 500 });
      expect(whole.map((job) => job.id)).toEqual(expect.arrayContaining([family.id, kin.id, stranger.id]));

      const ready = await jobs.getReadyJobs(project, { familyId: family.id, limit: 50 });
      expect(ready.map((job) => job.id).sort()).toEqual([family.id]);

      const blocked = await jobs.getBlockedJobs(project, { familyId: family.id });
      expect(blocked.map((job) => job.id)).toEqual([kin.id]);
      const allBlocked = await jobs.getBlockedJobs(project);
      expect(allBlocked.map((job) => job.id)).toEqual(expect.arrayContaining([kin.id, stranger.id]));
    });
  });
});
