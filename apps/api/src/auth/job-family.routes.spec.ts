import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import { WorkflowsController } from '../workflows/workflows.controller.js';
import { PipelineExpanderController } from '../pipelines/pipeline-expander.controller.js';
import { ThreadsController } from '../threads/threads.controller.js';
import { IngestController } from '../ingest/ingest.controller.js';
import { OrgQueriesController } from '../org-queries/org-queries.controller.js';
import type { AuthUser } from './auth.types.js';

/*
 * Rule jobs.family_scope beyond the routes that name a job in their path:
 * each of these takes a job, run, key or permissions from its body or query,
 * and asks JobFamilyService to hold it (the holds themselves are in
 * job-family.service.spec.ts).
 */

const TOKEN: AuthUser = {
  user_id: 'user_actor',
  is_job_token: true,
  job_id: 'shop-11111111.1',
  project_id: 'proj_shop',
  org_id: 'org_a',
  permissions: ['jobs:read', 'jobs:write', 'workflows:write', 'pipelines:write', 'threads:read', 'threads:write', 'orgs:read'],
};

function recordingFamily() {
  return {
    holdJob: vi.fn(async () => undefined),
    holdKin: vi.fn(async () => undefined),
    holdGrant: vi.fn(async () => undefined),
    holdSupersede: vi.fn(async () => undefined),
    holdThread: vi.fn(async () => undefined),
    // Another family's job, shop-22222222, is out of reach.
    keepReached: vi.fn(async <T>(_caller: unknown, rows: T[], jobIdOf: (row: T) => string | null | undefined) =>
      rows.filter((row) => jobIdOf(row) !== 'shop-22222222')),
  };
}

describe('routes that hold a body or query value to the job family', () => {
  it('workflow invoke holds the permissions it passes on; retry holds the workflow root to the family', async () => {
    const family = recordingFamily();
    const workflows = { invoke: vi.fn(async () => ({})), retry: vi.fn(async () => ({})) };
    const controller = new WorkflowsController(workflows as never, {} as never, family as never);
    await controller.invoke('proj_shop', 'restock', { permissions: ['jobs:admin'] } as never, TOKEN);
    expect(family.holdGrant).toHaveBeenCalledWith(TOKEN, ['jobs:admin'], 'Workflow "restock" invocation permissions');
    await controller.retry('proj_shop', { root_job_id: 'shop-22222222', failed: true } as never, TOKEN);
    expect(family.holdKin).toHaveBeenCalledWith(TOKEN, 'shop-22222222', 'retry the workflow of');
  });

  it('a refused hold stops the work before it starts', async () => {
    const family = { ...recordingFamily(), holdKin: vi.fn(async () => { throw new ForbiddenException('outside its family'); }) };
    const workflows = { retry: vi.fn(async () => ({})) };
    const controller = new WorkflowsController(workflows as never, {} as never, family as never);
    await expect(controller.retry('proj_shop', { root_job_id: 'shop-22222222', failed: true } as never, TOKEN))
      .rejects.toBeInstanceOf(ForbiddenException);
    expect(workflows.retry).not.toHaveBeenCalled();
  });

  it('a pipeline run with a dedupe key holds the run it would supersede', async () => {
    const family = recordingFamily();
    const expander = { expandPipeline: vi.fn(async () => ({})) };
    const controller = new PipelineExpanderController(expander as never, family as never);
    await controller.createRun('proj_shop', 'release', { git_sha: 'abc', dedupe_key: 'pr:shop:1' }, TOKEN);
    expect(family.holdSupersede).toHaveBeenCalledWith(TOKEN, 'pr:shop:1');
  });

  it('thread routes hold the thread and the job they filter on or post for', async () => {
    const family = recordingFamily();
    const thread = { id: 'thr_1', project_id: 'proj_shop', key: 'coord:job:shop-22222222' };
    const threads = { findById: vi.fn(async () => thread) };
    const events = { listEvents: vi.fn(async () => ({ data: [] })), createEvent: vi.fn(async () => ({})) };
    const controller = new ThreadsController(threads as never, events as never, {} as never, {} as never, family as never);
    await controller.listEvents('thr_1', undefined, 'shop-44444444', undefined, undefined, undefined, undefined, undefined, TOKEN);
    expect(family.holdThread).toHaveBeenCalledWith(TOKEN, thread, 'shop-44444444');
    await controller.createEvent('thr_1', { kind: 'note', job_id: 'shop-22222222' } as never, TOKEN);
    expect(family.holdThread).toHaveBeenLastCalledWith(TOKEN, thread, 'shop-22222222');
  });

  it('ingest records are held through the job that processes them', async () => {
    const family = recordingFamily();
    const ingest = {
      list: vi.fn(async () => ({ items: [{ id: 'ing_1', job_id: 'shop-11111111' }, { id: 'ing_2', job_id: 'shop-22222222' }, { id: 'ing_3', job_id: null }], total: 3 })),
      jobIdOf: vi.fn(async () => 'shop-22222222'),
      getDownloadUrl: vi.fn(async () => 'https://storage.example/file'),
      findById: vi.fn(async () => ({})),
    };
    const controller = new IngestController(ingest as never, family as never);
    const listed = await controller.list('proj_shop', undefined, 50, 0, TOKEN);
    expect(listed.items.map((item: { id: string }) => item.id)).toEqual(['ing_1', 'ing_3']);
    const res = { status: vi.fn(() => ({ redirect: vi.fn() })) };
    await controller.download('proj_shop', 'ing_2', res, TOKEN);
    expect(family.holdJob).toHaveBeenCalledWith(TOKEN, 'shop-22222222');
    await controller.show('proj_shop', 'ing_2', { user_id: 'user_actor' });
    expect(ingest.jobIdOf).toHaveBeenCalledTimes(1);
  });

  it('the org job list holds a project token to its own project, and a job token to what it may read', async () => {
    const family = recordingFamily();
    const service = { findJobs: vi.fn(async () => ({ items: [{ id: 'shop-11111111' }, { id: 'shop-22222222' }], next_cursor: null })) };
    const controller = new OrgQueriesController(service as never, family as never);
    const listed = await controller.listJobs('org_a', TOKEN);
    expect(service.findJobs).toHaveBeenCalledWith('org_a', expect.objectContaining({ project_id: 'proj_shop' }), 'user_actor');
    expect(listed.items.map((item) => item.id)).toEqual(['shop-11111111']);
    await expect(controller.listJobs('org_a', TOKEN, undefined, undefined, 'proj_other')).rejects.toBeInstanceOf(ForbiddenException);
  });
});
