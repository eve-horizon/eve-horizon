import { describe, expect, it, vi, beforeEach } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { PipelineExpanderService } from './pipeline-expander.service.js';

/**
 * A run's step jobs are inserted ready, and the orchestrator claims a ready job
 * as soon as the database announces it. So the run, its jobs and their blocks
 * relations must reach the database together: these tests check that every
 * write goes through one transaction, and that nothing is written when the
 * step graph is wrong.
 */

const m = vi.hoisted(() => ({
  tx: { transaction: true },
  writes: [] as string[],
  txJobs: null as unknown,
  txRuns: null as unknown,
  baseJobs: null as unknown,
  baseRuns: null as unknown,
}));

vi.mock('@eve/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@eve/db')>();
  return {
    ...actual,
    jobQueries: vi.fn((db: unknown) => (db === m.tx ? m.txJobs : m.baseJobs)),
    pipelineRunQueries: vi.fn((db: unknown) => (db === m.tx ? m.txRuns : m.baseRuns)),
  };
});

/** The step-permission ceiling is covered elsewhere; these tests let every check pass. */
const allowAllAccess = { can: async () => ({ allowed: true, source: 'test' }) } as never;

const unexpected = (name: string) => vi.fn(() => {
  throw new Error(`${name} was called outside the run's transaction`);
});

function stores() {
  let jobCounter = 0;
  m.txJobs = {
    generateJobId: vi.fn(async () => ({ id: `job_${++jobCounter}` })),
    create: vi.fn(async (row: Record<string, unknown>) => {
      m.writes.push(`job ${row.id} ${row.step_name} ${row.phase}`);
      return { ...row, created_at: new Date(), updated_at: new Date() };
    }),
    addDependency: vi.fn(async (from: string, to: string, type: string) => {
      m.writes.push(`relation ${from} ${type} ${to}`);
      return 'rel';
    }),
  };
  m.txRuns = {
    createRun: vi.fn(async (row: Record<string, unknown>) => {
      m.writes.push(`run ${row.status}`);
      return { ...row, created_at: new Date(), updated_at: new Date() };
    }),
    findActiveRunByDedupeKey: vi.fn(async (key: string) => (key === 'live' ? { id: 'prun_old' } : null)),
    updateRun: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      m.writes.push(`run ${id} ${patch.status}`);
    }),
    listStepRuns: vi.fn(async () => []),
    updateStepRun: vi.fn(),
  };
  m.baseJobs = {
    generateJobId: unexpected('jobs.generateJobId'),
    create: unexpected('jobs.create'),
    addDependency: unexpected('jobs.addDependency'),
  };
  m.baseRuns = {
    createRun: unexpected('runs.createRun'),
    findActiveRunByDedupeKey: unexpected('runs.findActiveRunByDedupeKey'),
    updateRun: unexpected('runs.updateRun'),
  };
}

function createService(manifestYaml: string, begin = vi.fn(async (work: (tx: unknown) => Promise<unknown>) => {
  m.writes.push('begin');
  const result = await work(m.tx);
  m.writes.push('commit');
  return result;
})) {
  const service = new PipelineExpanderService({ begin } as never, allowAllAccess);
  (service as any).projects = {
    findById: vi.fn(async () => ({ id: 'proj_test123', org_id: 'org_test123', slug: 'testproj' })),
  };
  (service as any).manifests = {
    findByProjectAndGitSha: vi.fn(async () => null),
    findLatestByProject: vi.fn(async () => ({ manifest_yaml: manifestYaml, manifest_hash: 'hash_test123' })),
  };
  return { service, begin };
}

const chain = `
name: test
pipelines:
  ship:
    steps:
      - name: build
        run: "echo build"
      - name: release
        depends_on: [build]
        run: "echo release"
      - name: deploy
        depends_on: [release]
        run: "echo deploy"
`;

describe('PipelineExpanderService - one write transaction per run', () => {
  beforeEach(() => {
    m.writes = [];
    stores();
  });

  it('writes the run, every step job and every relation inside one transaction', async () => {
    const { service, begin } = createService(chain);

    const response = await service.expandPipeline('proj_test123', { pipeline_name: 'ship', git_sha: 'abc123' });

    expect(begin).toHaveBeenCalledTimes(1);
    expect(m.writes).toEqual([
      'begin',
      'run pending',
      'job job_1 build ready',
      'job job_2 release ready',
      'job job_3 deploy ready',
      'relation job_2 blocks job_1',
      'relation job_3 blocks job_2',
      'commit',
    ]);
    expect(response.jobs.map((job) => job.id)).toEqual(['job_1', 'job_2', 'job_3']);
    expect(response.relations).toEqual([
      { from_job_id: 'job_2', to_job_id: 'job_1', relation_type: 'blocks' },
      { from_job_id: 'job_3', to_job_id: 'job_2', relation_type: 'blocks' },
    ]);
  });

  it('writes nothing when a step depends on a step the pipeline does not have', async () => {
    const { service, begin } = createService(`
name: test
pipelines:
  ship:
    steps:
      - name: build
        run: "echo build"
      - name: deploy
        depends_on: [relase]
        run: "echo deploy"
`);

    await expect(
      service.expandPipeline('proj_test123', { pipeline_name: 'ship', git_sha: 'abc123' }),
    ).rejects.toThrow(BadRequestException);
    expect(begin).not.toHaveBeenCalled();
    expect(m.writes).toEqual([]);
  });

  it('cancels the run it supersedes inside the same transaction', async () => {
    const { service } = createService(chain);

    await service.expandPipeline('proj_test123', { pipeline_name: 'ship', git_sha: 'abc123', dedupe_key: 'live' });

    expect(m.writes.slice(0, 3)).toEqual(['begin', 'run prun_old cancelled', 'run pending']);
    expect(m.writes.at(-1)).toBe('commit');
  });

  it('cancels nothing for a dry run or a refused request', async () => {
    const { service, begin } = createService(chain);

    await service.expandPipeline('proj_test123', { pipeline_name: 'ship', git_sha: 'abc123', dedupe_key: 'live', dry_run: true });
    await expect(
      service.expandPipeline('proj_test123', { pipeline_name: 'missing', git_sha: 'abc123', dedupe_key: 'live' }),
    ).rejects.toThrow();

    expect(begin).not.toHaveBeenCalled();
    expect(m.writes).toEqual([]);
  });

  it('fails the whole run when a write in the transaction fails', async () => {
    (m.txJobs as { addDependency: ReturnType<typeof vi.fn> }).addDependency
      .mockRejectedValueOnce(new Error('relation insert failed'));
    const begin = vi.fn(async (work: (tx: unknown) => Promise<unknown>) => {
      m.writes.push('begin');
      try {
        return await work(m.tx);
      } catch (error) {
        m.writes.push('rollback');
        throw error;
      }
    });
    const { service } = createService(chain, begin);

    await expect(
      service.expandPipeline('proj_test123', { pipeline_name: 'ship', git_sha: 'abc123' }),
    ).rejects.toThrow('relation insert failed');
    expect(m.writes.at(-1)).toBe('rollback');
    expect(m.writes).not.toContain('commit');
  });
});
