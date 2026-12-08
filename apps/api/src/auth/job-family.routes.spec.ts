import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import { WorkflowsController } from '../workflows/workflows.controller.js';
import { PipelineExpanderController } from '../pipelines/pipeline-expander.controller.js';
import { ThreadsController } from '../threads/threads.controller.js';
import { OrgThreadsController } from '../threads/org-threads.controller.js';
import { ProjectsController } from '../projects/projects.controller.js';
import { ChatController } from '../chat/chat.controller.js';
import { OrgQueriesController } from '../org-queries/org-queries.controller.js';
import type { AuthUser } from './auth.types.js';

/*
 * Rule jobs.family_scope beyond the routes that name a job in their path:
 * each of these takes a job, run, thread, key or permissions from its body,
 * query or result, and asks JobFamilyService to hold it (the holds
 * themselves are in job-family.service.spec.ts).
 */

const TOKEN: AuthUser = {
  user_id: 'user_actor',
  is_job_token: true,
  job_id: 'shop-11111111.1',
  project_id: 'proj_shop',
  org_id: 'org_a',
  permissions: ['jobs:read', 'jobs:write', 'workflows:write', 'pipelines:write', 'threads:read', 'threads:write', 'orgs:read', 'chat:write'],
};

function recordingFamily() {
  return {
    holdJob: vi.fn(async () => undefined),
    holdKin: vi.fn(async () => undefined),
    holdGrant: vi.fn(async () => undefined),
    holdSupersede: vi.fn(async () => undefined),
    holdThread: vi.fn(async () => undefined),
    keepThreads: vi.fn(async <T>(_caller: unknown, threads: T[]) => threads),
    // Another family's job, shop-22222222, is out of reach.
    keepReached: vi.fn(async <T>(_caller: unknown, rows: T[], jobIdOf: (row: T) => string | null | undefined) =>
      rows.filter((row) => jobIdOf(row) !== 'shop-22222222')),
  };
}

describe('routes that hold a body, query or listed value to the job family', () => {
  it('workflow invoke holds the permissions it asks for; retry holds the workflow root to the family', async () => {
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

  it('thread routes hold coordination threads, and an event is posted only for the family\'s jobs', async () => {
    const family = recordingFamily();
    const thread = { id: 'thr_1', project_id: 'proj_shop', key: 'coord:job:shop-22222222' };
    const threads = { findById: vi.fn(async () => thread) };
    const events = { listEvents: vi.fn(async () => ({ data: [] })), createEvent: vi.fn(async () => ({})) };
    const controller = new ThreadsController(threads as never, events as never, {} as never, {} as never, family as never);
    await controller.listEvents('thr_1', undefined, 'shop-44444444', undefined, undefined, undefined, undefined, undefined, TOKEN);
    expect(family.holdThread).toHaveBeenCalledWith(TOKEN, thread);
    await controller.createEvent('thr_1', { kind: 'note', job_id: 'shop-44444444' } as never, TOKEN);
    expect(family.holdKin).toHaveBeenCalledWith(TOKEN, 'shop-44444444', 'post an event for');
  });

  it('org thread routes, thread lists and chat routing hold coordination threads too', async () => {
    const family = recordingFamily();
    const thread = { id: 'thr_1', project_id: 'proj_shop', org_id: 'org_a', key: 'coord:job:shop-22222222' };
    const orgThread = { id: 'thr_3', project_id: null, org_id: 'org_a', key: 'org:org_a:y' };
    const threadsService = {
      findByIdInOrg: vi.fn(async () => thread),
      listOrgThreads: vi.fn(async () => ({ threads: [thread, { id: 'thr_2', project_id: 'proj_other', key: 'x' }, orgThread] })),
    };
    const orgThreads = new OrgThreadsController(threadsService as never, { requireProjectAccessFromOrgRoute: async () => undefined } as never, family as never);
    await orgThreads.show('org_a', 'thr_1', TOKEN);
    expect(family.holdThread).toHaveBeenCalledWith(TOKEN, thread);
    const listed = await orgThreads.list('org_a', 'project', undefined, undefined, undefined, TOKEN);
    expect(family.keepThreads).toHaveBeenCalledWith(TOKEN, [thread, orgThread]);
    expect(listed.threads.map((t) => t.id)).toEqual(['thr_1', 'thr_3']);

    const projects = { listThreads: vi.fn(async () => ({ threads: [thread] })) };
    const projectsController = new ProjectsController(projects as never, family as never);
    await projectsController.listThreads('proj_shop', 50, 0, TOKEN);
    expect(family.keepThreads).toHaveBeenLastCalledWith(TOKEN, [thread]);

    const chat = new ChatController({ routeMessage: vi.fn(async () => ({})) } as never, family as never);
    await chat.routeMessage('proj_shop', { provider: 'api', text: 'hi', thread_key: 'coord:job:shop-22222222' } as never, TOKEN);
    expect(family.holdThread).toHaveBeenLastCalledWith(TOKEN, { key: 'coord:job:shop-22222222' });
  });

  it('the org job list holds a project token to its own project, and a job token to what it may read', async () => {
    const family = recordingFamily();
    const service = { findJobs: vi.fn(async () => ({ items: [
      { id: 'shop-11111111', project_id: 'proj_shop' },
      { id: 'shop-22222222', project_id: 'proj_shop' },
      { id: 'mill-11111111', project_id: 'proj_mill' },
    ], next_cursor: null })) };
    const controller = new OrgQueriesController(service as never, family as never);
    const listed = await controller.listJobs('org_a', TOKEN);
    expect(service.findJobs).toHaveBeenCalledWith('org_a', expect.objectContaining({ project_id: 'proj_shop' }), 'user_actor');
    expect(listed.items.map((item) => item.id)).toEqual(['shop-11111111']);
    // Asking for another project, by id or slug, lists none of its jobs.
    const other = await controller.listJobs('org_a', TOKEN, undefined, undefined, 'mill');
    expect(other.items.map((item) => item.id)).toEqual(['shop-11111111']);
  });
});
