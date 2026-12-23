import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessInvocation, HarnessResult } from '@eve/shared';

/**
 * `hints.log: lifecycle` in the orchestrator: the setting goes from the job's
 * stored hints onto its invocation, and what comes back is filtered here too,
 * so a worker of an older release, or one that answers with an error page,
 * cannot put content on the attempt.
 */
const SECRET = 'the-private-words';

vi.mock('@eve/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@eve/db')>()),
  projectQueries: vi.fn(() => ({ findById: vi.fn(async () => ({ id: 'proj_letters', org_id: 'org_letters', repo_url: 'https://git.example.com/letters.git', branch: 'main' })) })),
  agentQueries: vi.fn(() => ({ findByProjectAndId: vi.fn(async () => null), findByOrgAndSlug: vi.fn(async () => null) })),
  runnerModeFor: vi.fn(async () => ({ profile: 'strict', podsOnly: false, required: true })),
}));

import { LoopService } from './loop.service';

const log = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
const completeAttempt = vi.fn(async (id: string, status: string, fields: Record<string, unknown>) => ({ id, status, ...fields }));
const markJobFailed = vi.fn();
const jobs = { completeAttempt, markJobFailed, findById: vi.fn(async () => ({ phase: 'active' })) };

function loopWith(result: HarnessResult) {
  const loop = Object.create(LoopService.prototype) as Record<string, any>;
  const execute = vi.fn(async (_invocation: HarnessInvocation) => result);
  Object.assign(loop, {
    db: (() => []) as never, logger: log, agentRuntimeConfigured: false,
    workerService: { execute, executeScript: execute },
    resolveWorkerImage: vi.fn(async () => undefined),
    selectHarnessAndRoute: vi.fn(async () => ({ harnessSpec: 'claude', profileHash: null, profileSource: null })),
    resolveJobScope: vi.fn(async () => ({ orgFsMount: { mode: 'none' }, tokenScope: null })),
    tryPersistAttemptReceipt: vi.fn(), tryChargeForReceipt: vi.fn(), emitJobFailureEvent: vi.fn(),
    emitJobAttemptCompletedEvent: vi.fn(), cancelStagedBacklogChildren: vi.fn(),
  });
  return { loop, execute };
}

const job = (hints: Record<string, unknown>, executionType = 'agent') => ({
  id: 'letters-1.1', project_id: 'proj_letters', title: 'Sort', parent_id: 'letters-1', execution_type: executionType, hints,
  harness_options: null, git_json: null, workspace_json: null, resource_refs: [], token_permissions: null, actor_user_id: null,
  user_secrets_excluded: false, secrets_allowlist: null, harness_profile: null,
});
const attempt = { id: 'att_1', agent_id: 'sorter', attempt_number: 1 };
const context = { projectId: 'proj_letters', workspacePath: '/ws', enrichedDescription: '' };
const RESULT = {
  attemptId: 'att_1', success: true, exitCode: 0, durationMs: 5, tokenInput: 11, tokenOutput: 7,
  resultText: SECRET, resultJson: { eve: { status: 'success', summary: SECRET }, letters: [SECRET] },
} as unknown as HarnessResult;

beforeEach(() => vi.clearAllMocks());

describe('hints.log: lifecycle', () => {
  it("puts the setting on the invocation from the job's hints, and only then", async () => {
    const quiet = loopWith(RESULT);
    await quiet.loop.dispatchAndAwait(job({ log: 'lifecycle' }), attempt, jobs, context);
    expect(quiet.execute.mock.calls[0][0]).toMatchObject({ log: 'lifecycle' });

    const full = loopWith(RESULT);
    await full.loop.dispatchAndAwait(job({}), attempt, jobs, context);
    expect(full.execute.mock.calls[0][0]).not.toHaveProperty('log');
  });

  it.each(['agent', 'script'])('drops content from what a worker returns for an %s job, and keeps its status', async (type) => {
    const outcome = await loopWith(RESULT).loop.dispatchAndAwait(job({ log: 'lifecycle' }, type), attempt, jobs, context);
    expect(JSON.stringify([outcome, completeAttempt.mock.calls, log.log.mock.calls])).not.toContain(SECRET);
    expect(outcome.result).toEqual({ attemptId: 'att_1', success: true, exitCode: 0, durationMs: 5, tokenInput: 11, tokenOutput: 7,
      resultJson: { eve: { status: 'success' } } });
    expect(completeAttempt).toHaveBeenCalledWith('att_1', 'succeeded', expect.objectContaining({ resultJson: { eve: { status: 'success' } } }));
  });

  it("still fails a job whose json-result says so, with a code for the worker's own words", async () => {
    const failed = await loopWith({ ...RESULT, resultJson: { eve: { status: 'failed', summary: SECRET } } } as never)
      .loop.dispatchAndAwait(job({ log: 'lifecycle' }), attempt, jobs, context);
    expect(failed.result.resultJson).toEqual({ eve: { status: 'failed' } });
    expect(completeAttempt.mock.calls.at(-1)?.[1]).toBe('failed');

    await loopWith({ attemptId: 'att_1', success: false, exitCode: 1, error: `Worker returned 500: ${SECRET}` } as never)
      .loop.dispatchAndAwait(job({ log: 'lifecycle' }), attempt, jobs, context);
    expect(completeAttempt.mock.calls.at(-1)?.[2]).toMatchObject({ errorMessage: 'runner_unavailable: No runner could be started or reached' });
    expect(JSON.stringify(completeAttempt.mock.calls)).not.toContain(SECRET);
  });

  it('leaves the result of any other job as it is', async () => {
    const outcome = await loopWith(RESULT).loop.dispatchAndAwait(job({}), attempt, jobs, context);
    expect(outcome.result).toBe(RESULT);
  });

  it('reduces an error thrown while the job was processed', async () => {
    await loopWith(RESULT).loop.handleProcessJobError(job({ log: 'lifecycle' }), attempt, jobs, new Error(SECRET));
    expect(markJobFailed).toHaveBeenLastCalledWith('letters-1.1', 'job_failed: The job failed');
    expect(JSON.stringify([completeAttempt.mock.calls, log.error.mock.calls])).not.toContain(SECRET);

    await loopWith(RESULT).loop.handleProcessJobError(job({}), attempt, jobs, new Error(SECRET));
    expect(markJobFailed).toHaveBeenLastCalledWith('letters-1.1', SECRET);
  });
});
