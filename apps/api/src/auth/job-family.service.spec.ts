import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { FAMILY_SCOPE_RULE, familyReader, JobFamilyService } from './job-family.service.js';
import { PermissionGuard } from './permission.guard.js';
import { LINKED_JOB_READ_KEY, PERMISSION_KEY } from './permission.decorator.js';
import { IS_PUBLIC_KEY } from './auth.decorator.js';
import { workStartOptions } from './token-scope.js';
import type { AuthUser } from './auth.types.js';

/*
 * Rule jobs.family_scope (project, rule set 5): a job token acts on the jobs
 * of its own family, and reads the jobs linked to its family by a dependency
 * (their record, result and attachments). Any other job in its project is
 * allowed and recorded under `audit` and refused under `strict`, by any route
 * and method.
 */

type Profile = 'legacy' | 'audit' | 'strict';

/** Each job's family, as the database sets it (migration 00127). */
const FAMILY: Record<string, string> = {
  'shop-11111111': 'shop-11111111',
  'shop-11111111.1': 'shop-11111111',
  'shop-11111111.1.1': 'shop-11111111',
  'shop-11111111.2': 'shop-11111111',
  // A new root job that shop-11111111.1 created: in its creator's family.
  'shop-33333333': 'shop-11111111',
  // Another person's work in the same project.
  'shop-22222222': 'shop-22222222',
  'shop-22222222.1': 'shop-22222222',
  // An upstream that shop-11111111.2 depends on.
  'shop-44444444': 'shop-44444444',
  // The steps of pipeline run prun_1, and of prun_2.
  'shop-55555555': 'prun_1',
  'shop-66666666': 'prun_1',
  'shop-77777777': 'prun_2',
};
/** [dependent, upstream] */
const LINKS: Array<[string, string]> = [['shop-11111111.2', 'shop-44444444'], ['shop-22222222', 'shop-22222222.1']];
const RUNS: Record<string, string[]> = { prun_1: ['shop-55555555', 'shop-66666666'], prun_2: ['shop-77777777'] };

const fakeJobs = vi.hoisted(() => ({
  reachFrom: vi.fn(),
  familyOf: vi.fn(),
  runReachedFrom: vi.fn(),
  jobOfBatch: vi.fn(),
}));
const fakeRuns = vi.hoisted(() => ({ findActiveRunByDedupeKey: vi.fn() }));

vi.mock('@eve/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@eve/db')>();
  return { ...actual, jobQueries: vi.fn(() => fakeJobs), pipelineRunQueries: vi.fn(() => fakeRuns) };
});

/** Active runs by dedupe key, and a job of each batch by idempotency key, in project proj_shop. */
const ACTIVE_RUNS: Record<string, string> = { 'pr:shop:1': 'prun_1', 'pr:shop:2': 'prun_2' };
const BATCHES: Record<string, string> = { 'restock-mon': 'shop-33333333', 'audit-mon': 'shop-22222222.1' };

function bindFakeJobs() {
  fakeJobs.reachFrom.mockImplementation(async (reader: string, ids: string[]) =>
    ids.filter((id) => id in FAMILY).map((id) => ({
      id,
      kin: FAMILY[id] === FAMILY[reader],
      linked: LINKS.some(([a, b]) => (a === id && FAMILY[b] === FAMILY[reader]) || (b === id && FAMILY[a] === FAMILY[reader])),
    })));
  fakeJobs.familyOf.mockImplementation(async (id: string) => FAMILY[id] ?? null);
  fakeJobs.runReachedFrom.mockImplementation(async (reader: string, run: string) =>
    run in RUNS ? RUNS[run].some((step) => FAMILY[step] === FAMILY[reader]) : null);
  fakeJobs.jobOfBatch.mockImplementation(async (project: string, key: string) =>
    (project === 'proj_shop' ? BATCHES[key] ?? null : null));
  fakeRuns.findActiveRunByDedupeKey.mockImplementation(async (key: string, project: string) =>
    (project === 'proj_shop' && key in ACTIVE_RUNS ? { id: ACTIVE_RUNS[key] } : null));
}

function setup(profile: Profile) {
  const findings: Array<{ rule: string; projectId?: string | null; detail?: Record<string, unknown> }> = [];
  const security = {
    effectiveProfile: vi.fn(async () => profile),
    decide: vi.fn(async (rule: string, ctx: { projectId?: string | null; detail?: Record<string, unknown> }) => {
      if (profile !== 'legacy') findings.push({ rule, projectId: ctx.projectId, detail: ctx.detail });
      return profile;
    }),
    gate: vi.fn(async (rule: string, ctx: { projectId?: string | null; detail?: Record<string, unknown> }, message?: string) => {
      if (profile === 'legacy') return 'allowed';
      findings.push({ rule, projectId: ctx.projectId, detail: ctx.detail });
      if (profile === 'strict') throw new ForbiddenException(`${message} (rule ${rule})`);
      return 'recorded';
    }),
  };
  const family = new JobFamilyService({} as never, security as never);
  return { family, security, findings };
}

const tokenFor = (jobId: string, extra: Partial<AuthUser> = {}): AuthUser => ({
  user_id: 'user_actor',
  is_job_token: true,
  job_id: jobId,
  project_id: 'proj_shop',
  org_id: 'org_a',
  permissions: ['jobs:read', 'jobs:write', 'pipelines:read'],
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  bindFakeJobs();
});

describe('familyReader', () => {
  it('holds job tokens only, and not one granted jobs:admin', () => {
    expect(familyReader(tokenFor('shop-11111111'))).toBe('shop-11111111');
    expect(familyReader(tokenFor('shop-11111111', { permissions: ['jobs:admin'] }))).toBeNull();
    expect(familyReader({ user_id: 'user_actor' })).toBeNull();
    expect(familyReader({ user_id: 'svc', is_service_token: true, project_id: 'proj_shop' })).toBeNull();
    expect(familyReader(undefined)).toBeNull();
  });
});

describe('JobFamilyService.holdJob', () => {
  it('reaches its own family wherever it sits: root, parent, siblings, descendants and jobs it created', async () => {
    const { family, findings } = setup('strict');
    const token = tokenFor('shop-11111111.1');
    for (const id of ['shop-11111111.1', 'shop-11111111.1.1', 'shop-11111111', 'shop-11111111.2', 'shop-33333333']) {
      await expect(family.holdJob(token, id)).resolves.toBeUndefined();
    }
    expect(findings).toEqual([]);
  });

  it('looks nothing up for the job itself or a job below it', async () => {
    const { family } = setup('strict');
    await family.holdJob(tokenFor('shop-11111111.1'), 'shop-11111111.1.1');
    expect(fakeJobs.reachFrom).not.toHaveBeenCalled();
  });

  it('reaches a job linked to its family by a dependency, from anywhere in the family', async () => {
    const { family, findings } = setup('strict');
    await expect(family.holdJob(tokenFor('shop-11111111.2'), 'shop-44444444')).resolves.toBeUndefined();
    await expect(family.holdJob(tokenFor('shop-11111111.1'), 'shop-44444444')).resolves.toBeUndefined();
    // And the upstream's own token reaches the job that depends on it.
    await expect(family.holdJob(tokenFor('shop-44444444'), 'shop-11111111.2')).resolves.toBeUndefined();
    expect(findings).toEqual([]);
  });

  it('reaches the other steps of its own pipeline run', async () => {
    const { family } = setup('strict');
    await expect(family.holdJob(tokenFor('shop-55555555'), 'shop-66666666')).resolves.toBeUndefined();
  });

  it('refuses another family under strict, naming both jobs, and what that family links to', async () => {
    const { family, findings } = setup('strict');
    const token = tokenFor('shop-11111111.1');
    await expect(family.holdJob(token, 'shop-22222222')).rejects.toThrow(
      /job shop-11111111\.1 may not reach job shop-22222222 \(rule jobs\.family_scope\)/,
    );
    await expect(family.holdJob(token, 'shop-22222222.1')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(family.holdJob(tokenFor('shop-55555555'), 'shop-77777777')).rejects.toBeInstanceOf(ForbiddenException);
    expect(findings[0]).toEqual({
      rule: FAMILY_SCOPE_RULE,
      projectId: 'proj_shop',
      detail: { reader_job_id: 'shop-11111111.1', job_id: 'shop-22222222' },
    });
  });

  it('allows and records under audit, and allows under legacy', async () => {
    const audit = setup('audit');
    await expect(audit.family.holdJob(tokenFor('shop-11111111'), 'shop-22222222')).resolves.toBeUndefined();
    expect(audit.findings).toHaveLength(1);
    const legacy = setup('legacy');
    await expect(legacy.family.holdJob(tokenFor('shop-11111111'), 'shop-22222222')).resolves.toBeUndefined();
    expect(legacy.findings).toEqual([]);
  });

  it('leaves a job that does not exist to the route, and people and jobs:admin tokens alone', async () => {
    const { family, security } = setup('strict');
    await expect(family.holdJob(tokenFor('shop-11111111'), 'shop-99999999')).resolves.toBeUndefined();
    await expect(family.holdJob({ user_id: 'user_actor' }, 'shop-22222222')).resolves.toBeUndefined();
    await expect(family.holdJob(tokenFor('shop-11111111', { permissions: ['jobs:admin'] }), 'shop-22222222')).resolves.toBeUndefined();
    expect(security.gate).not.toHaveBeenCalled();
  });
});

describe('JobFamilyService.holdKin', () => {
  it('lets a job token act only within its own family: a dependency link is not enough', async () => {
    const { family } = setup('strict');
    await expect(family.holdKin(tokenFor('shop-11111111.1'), 'shop-11111111.2', 'add a job under')).resolves.toBeUndefined();
    await expect(family.holdKin(tokenFor('shop-11111111.2'), 'shop-44444444', 'add a job under')).rejects.toThrow(
      /may not add a job under job shop-44444444, outside its family \(a job linked by a dependency may only be read/,
    );
    await expect(family.holdKin(tokenFor('shop-11111111'), 'shop-22222222', 'retry the workflow of')).rejects.toThrow(
      /may not retry the workflow of job shop-22222222, outside its family \(rule/,
    );
  });
});

describe('JobFamilyService.holdGrant', () => {
  it('lets a job token pass on only permissions it holds itself, jobs:admin included', async () => {
    const { family, findings } = setup('strict');
    const token = tokenFor('shop-11111111.1');
    await expect(family.holdGrant(token, ['jobs:read', 'jobs:write'], 'Workflow "restock" invocation permissions')).resolves.toBeUndefined();
    await expect(family.holdGrant(token, ['jobs:admin', 'jobs:read', 'secrets:read'], 'Workflow "restock" invocation permissions'))
      .rejects.toThrow(/Workflow "restock" invocation permissions may not carry jobs:admin, secrets:read, which job shop-11111111\.1's token does not hold/);
    expect(findings[0].detail).toEqual({ reader_job_id: 'shop-11111111.1', permissions: 'jobs:admin,secrets:read' });
  });

  it('records under audit, and leaves people, jobs:admin tokens and no permissions alone', async () => {
    const audit = setup('audit');
    await expect(audit.family.holdGrant(tokenFor('shop-11111111'), ['jobs:admin'], 'x')).resolves.toBeUndefined();
    expect(audit.findings).toHaveLength(1);
    const { family, security } = setup('strict');
    await family.holdGrant({ user_id: 'user_actor' }, ['jobs:admin'], 'x');
    await family.holdGrant(tokenFor('shop-11111111', { permissions: ['jobs:admin'] }), ['secrets:read'], 'x');
    await family.holdGrant(tokenFor('shop-11111111'), undefined, 'x');
    expect(security.gate).not.toHaveBeenCalled();
  });
});

describe('JobFamilyService.holdSupersede and holdBatchReplay', () => {
  it('cancels by dedupe key only a run of its own family, in its own project', async () => {
    const { family } = setup('strict');
    const step = tokenFor('shop-55555555');
    await expect(family.holdSupersede(step, 'pr:shop:1')).resolves.toBeUndefined();
    await expect(family.holdSupersede(step, 'pr:shop:2')).rejects.toThrow(/may not reach pipeline run prun_2/);
    await expect(family.holdSupersede(step, 'pr:shop:none')).resolves.toBeUndefined();
    await expect(family.holdSupersede(step, undefined)).resolves.toBeUndefined();
    expect(fakeRuns.findActiveRunByDedupeKey).toHaveBeenCalledWith('pr:shop:1', 'proj_shop');
  });

  it('replays by idempotency key only a batch of its own family', async () => {
    const { family } = setup('strict');
    const token = tokenFor('shop-11111111.1');
    await expect(family.holdBatchReplay(token, 'proj_shop', 'restock-mon')).resolves.toBeUndefined();
    await expect(family.holdBatchReplay(token, 'proj_shop', 'audit-mon')).rejects.toThrow(/may not replay the batch of job shop-22222222\.1/);
    await expect(family.holdBatchReplay(token, 'proj_shop', 'new-key')).resolves.toBeUndefined();
  });
});

describe('JobFamilyService.holdThread and keepThreads', () => {
  it('holds a coordination thread to its job\'s family, and leaves other threads to the project', async () => {
    const { family } = setup('strict');
    const token = tokenFor('shop-11111111.1');
    await expect(family.holdThread(token, { key: 'coord:job:shop-11111111' })).resolves.toBeUndefined();
    await expect(family.holdThread(token, { key: 'coord:job:shop-22222222' })).rejects.toThrow(
      /may not use the coordination thread of job shop-22222222/,
    );
    // A linked job's coordination thread is not its to use.
    await expect(family.holdThread(tokenFor('shop-11111111.2'), { key: 'coord:job:shop-44444444' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(family.holdThread(token, { key: 'slack:T1:C123' })).resolves.toBeUndefined();
    await expect(family.holdThread(token, { key: undefined })).resolves.toBeUndefined();
    await expect(family.holdThread({ user_id: 'user_actor' }, { key: 'coord:job:shop-22222222' })).resolves.toBeUndefined();
  });

  it('drops other families\' coordination threads from a list under strict, linked ones included', async () => {
    const { family, findings } = setup('strict');
    const threads = [
      { id: 'thr_own', key: 'coord:job:shop-11111111' },
      { id: 'thr_other', key: 'coord:job:shop-22222222' },
      { id: 'thr_linked', key: 'coord:job:shop-44444444' },
      { id: 'thr_chat', key: 'slack:T1:C123' },
    ];
    const kept = await family.keepThreads(tokenFor('shop-11111111.2'), threads);
    expect(kept.map((thread) => thread.id)).toEqual(['thr_own', 'thr_chat']);
    expect(findings[0].detail).toEqual({ reader_job_id: 'shop-11111111.2', other_family_jobs_found: 2 });
    const audit = setup('audit');
    expect(await audit.family.keepThreads(tokenFor('shop-11111111.2'), threads)).toBe(threads);
  });
});

describe('JobFamilyService.holdRun', () => {
  it('reaches its family\'s pipeline runs only, and leaves an unknown run to the route', async () => {
    const { family } = setup('strict');
    await expect(family.holdRun(tokenFor('shop-55555555'), 'prun_1')).resolves.toBeUndefined();
    await expect(family.holdRun(tokenFor('shop-55555555'), 'prun_2')).rejects.toThrow(/may not reach pipeline run prun_2/);
    await expect(family.holdRun(tokenFor('shop-11111111'), 'prun_1')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(family.holdRun(tokenFor('shop-11111111'), 'prun_missing')).resolves.toBeUndefined();
  });
});

describe('JobFamilyService.listWithin', () => {
  const rows = [{ id: 'shop-11111111', family_id: 'shop-11111111' }, { id: 'shop-22222222', family_id: 'shop-22222222' }];

  it('under strict, runs the query for the family alone, in SQL', async () => {
    const { family, findings } = setup('strict');
    const query = vi.fn(async (familyId: string | undefined) => rows.filter((row) => !familyId || row.family_id === familyId));
    const listed = await family.listWithin(tokenFor('shop-11111111.1'), 'proj_shop', query);
    expect(query).toHaveBeenCalledWith('shop-11111111');
    expect(listed.map((row) => row.id)).toEqual(['shop-11111111']);
    expect(findings).toEqual([]);
  });

  it('under audit, runs it whole and records a list that holds other families', async () => {
    const { family, findings } = setup('audit');
    const query = vi.fn(async () => rows);
    expect(await family.listWithin(tokenFor('shop-11111111.1'), 'proj_shop', query)).toBe(rows);
    expect(query).toHaveBeenCalledWith(undefined);
    expect(findings).toEqual([{
      rule: FAMILY_SCOPE_RULE,
      projectId: 'proj_shop',
      detail: { reader_job_id: 'shop-11111111.1', other_family_rows_listed: 1 },
    }]);
    await family.listWithin(tokenFor('shop-11111111.1'), 'proj_shop', async () => [rows[0]]);
    expect(findings).toHaveLength(1);
  });

  it('counts rows with no family (a pipeline run with no steps) as another family\'s', async () => {
    const { family, findings } = setup('audit');
    await family.listWithin(tokenFor('shop-11111111.1'), 'proj_shop', async () => [{ id: 'prun_9', family_id: null }]);
    expect(findings).toHaveLength(1);
  });

  it('is governed by the token\'s own project, whether the route named it by id or slug', async () => {
    const { family, security } = setup('strict');
    await family.listWithin(tokenFor('shop-11111111.1'), 'shop', async () => rows);
    expect(security.effectiveProfile).toHaveBeenCalledWith({ projectId: 'proj_shop' }, 'project', FAMILY_SCOPE_RULE);
  });

  it('runs it whole for people', async () => {
    const { family, security } = setup('strict');
    const query = vi.fn(async () => rows);
    await family.listWithin({ user_id: 'user_actor' }, 'proj_shop', query);
    expect(query).toHaveBeenCalledWith(undefined);
    expect(security.effectiveProfile).not.toHaveBeenCalled();
  });
});

describe('JobFamilyService.keepReached', () => {
  const found = [
    { source: 'attachments', job_id: 'shop-11111111.2' },
    { source: 'attachments', job_id: 'shop-22222222' },
    { source: 'attachments', job_id: 'shop-44444444' },
    { source: 'docs', path: '/notes.md' },
  ];
  const jobIdOf = (row: { job_id?: string }) => row.job_id;

  it('drops the rows of jobs it does not reach under strict, and keeps rows with no job', async () => {
    const { family, findings } = setup('strict');
    const kept = await family.keepReached(tokenFor('shop-11111111.1'), found, jobIdOf);
    expect(kept).toEqual([found[0], found[2], found[3]]);
    expect(findings[0].detail).toEqual({ reader_job_id: 'shop-11111111.1', other_family_jobs_found: 1 });
  });

  it('keeps them and records under audit', async () => {
    const { family, findings } = setup('audit');
    expect(await family.keepReached(tokenFor('shop-11111111.1'), found, jobIdOf)).toBe(found);
    expect(findings).toHaveLength(1);
  });
});

describe('workStartOptions', () => {
  it('names the creating job for work a job token starts, and none for a person', () => {
    expect(workStartOptions(tokenFor('shop-11111111.1')).createdByJobId).toBe('shop-11111111.1');
    expect(workStartOptions({ user_id: 'user_actor' }).createdByJobId).toBeUndefined();
  });
});

describe('PermissionGuard holds every job route to the family', () => {
  function guardFor(profile: Profile, required = ['jobs:read'], linkedRead = false) {
    const { family, findings } = setup(profile);
    const rbacService = {
      getResourceProjectContext: vi.fn(async (_kind: string, id: string) => {
        if (!(id in FAMILY) && !(id in RUNS)) throw new NotFoundException('Not found');
        return { project_id: 'proj_shop', org_id: 'org_a' };
      }),
      getProjectOrgId: vi.fn(async () => 'org_a'),
    };
    const reflector = {
      getAllAndOverride: vi.fn((key: string) => {
        if (key === PERMISSION_KEY) return required;
        if (key === IS_PUBLIC_KEY) return false;
        if (key === LINKED_JOB_READ_KEY) return linkedRead;
        return undefined;
      }),
    };
    const guard = new PermissionGuard({ isEnabled: () => true } as never, rbacService as never, reflector as never, family);
    return { guard, findings };
  }

  function call(guard: PermissionGuard, user: AuthUser, method: string, route: string, params: Record<string, string>) {
    const url = Object.entries(params).reduce((path, [key, value]) => path.replace(`:${key}`, value), route);
    const request = { user, method, params, url, routeOptions: { url: route } };
    return guard.canActivate({
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => function handler() {},
      getClass: () => class Controller {},
    } as never);
  }

  const token = tokenFor('shop-11111111.1');

  it('refuses another family on flat job routes, for reads and writes alike', async () => {
    const { guard } = guardFor('strict', ['jobs:write']);
    for (const method of ['GET', 'HEAD', 'PATCH', 'POST', 'DELETE']) {
      await expect(call(guard, token, method, '/jobs/:job_id', { job_id: 'shop-22222222' })).rejects.toBeInstanceOf(ForbiddenException);
    }
    await expect(call(guard, token, 'PATCH', '/jobs/:job_id', { job_id: 'shop-11111111.2' })).resolves.toBe(true);
  });

  it('refuses another family on project-prefixed job routes', async () => {
    const { guard } = guardFor('strict');
    await expect(call(guard, token, 'GET', '/projects/:project_id/jobs/:job_id/attempts/:attempt_num/logs', {
      project_id: 'proj_shop', job_id: 'shop-22222222', attempt_num: '1',
    })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(call(guard, token, 'GET', '/projects/:project_id/jobs/:job_id/attempts', {
      project_id: 'proj_shop', job_id: 'shop-11111111',
    })).resolves.toBe(true);
  });

  it('refuses another family\'s pipeline runs, flat or under the project', async () => {
    const { guard } = guardFor('strict', ['pipelines:read']);
    const step = tokenFor('shop-55555555');
    await expect(call(guard, step, 'GET', '/pipeline-runs/:runId/logs', { runId: 'prun_2' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(call(guard, step, 'GET', '/projects/:id/pipelines/:name/runs/:runId', { id: 'proj_shop', name: 'audit', runId: 'prun_2' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(call(guard, step, 'GET', '/projects/:id/runs/:runId', { id: 'proj_shop', runId: 'prun_1' })).resolves.toBe(true);
  });

  it('lets a linked job be read only through its record, result and attachments, with GET or HEAD', async () => {
    const dependent = tokenFor('shop-11111111.2');
    const reads = guardFor('strict', ['jobs:read'], true).guard;
    await expect(call(reads, dependent, 'GET', '/jobs/:job_id/result', { job_id: 'shop-44444444' })).resolves.toBe(true);
    await expect(call(reads, dependent, 'HEAD', '/jobs/:job_id', { job_id: 'shop-44444444' })).resolves.toBe(true);
    await expect(call(reads, dependent, 'GET', '/jobs/:job_id', { job_id: 'shop-22222222' })).rejects.toBeInstanceOf(ForbiddenException);
    // The same mark does not let a write through.
    await expect(call(reads, dependent, 'POST', '/jobs/:job_id', { job_id: 'shop-44444444' })).rejects.toBeInstanceOf(ForbiddenException);
    // Routes that open up the linked job's relatives, or act on it, need the family.
    const other = guardFor('strict', ['jobs:write']).guard;
    for (const [method, route] of [['GET', '/jobs/:job_id/context'], ['GET', '/jobs/:job_id/tree'], ['PATCH', '/jobs/:job_id'], ['POST', '/jobs/:job_id/claim']]) {
      await expect(call(other, dependent, method, route, { job_id: 'shop-44444444' })).rejects.toThrow(/may only be read/);
    }
  });

  it('records under audit and lets the request through', async () => {
    const { guard, findings } = guardFor('audit');
    await expect(call(guard, token, 'GET', '/jobs/:job_id', { job_id: 'shop-22222222' })).resolves.toBe(true);
    expect(findings).toHaveLength(1);
  });
});
