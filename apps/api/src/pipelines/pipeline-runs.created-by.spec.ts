import { describe, expect, it, vi } from 'vitest';
import { PipelineRunsService } from './pipeline-runs.service.js';

/*
 * A pipeline run a job token starts puts its steps in the starting job's
 * family (rule jobs.family_scope), so the creating job must reach the
 * expander that writes them.
 */
describe('PipelineRunsService.createRun', () => {
  it('passes the job that started the run on to the jobs it writes', async () => {
    const expander = { expandPipeline: vi.fn(async () => { throw new Error('stop after the expander'); }) };
    const service = new PipelineRunsService(null as never, expander as never);
    const internals = service as unknown as { ensureProjectExists: () => Promise<void>; getPipeline: () => Promise<unknown> };
    vi.spyOn(internals, 'ensureProjectExists').mockResolvedValue(undefined);
    vi.spyOn(internals, 'getPipeline').mockResolvedValue({ manifest: {}, pipeline: { steps: [{ name: 'build' }] } });

    await expect(service.createRun('proj_a', 'release', {} as never, 'async', {
      actorUserId: 'user_actor',
      userSecretsExcluded: false,
      createdByJobId: 'shop-11111111.1',
    })).rejects.toThrow('stop after the expander');

    expect(expander.expandPipeline).toHaveBeenCalledWith(
      'proj_a',
      expect.objectContaining({ pipeline_name: 'release' }),
      'user_actor',
      expect.objectContaining({ createdByJobId: 'shop-11111111.1' }),
    );
  });
});
