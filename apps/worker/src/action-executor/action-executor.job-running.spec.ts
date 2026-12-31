import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionExecutorService } from './action-executor.service.js';

// The orchestrator ends an attempt that logs nothing for fifteen minutes, and a
// job service's output is logged when it ends.

function setup(runJobService: () => Promise<unknown>) {
  const service = new ActionExecutorService(null as never, { runJobService } as never, {} as never);
  const appendLog = vi.fn().mockResolvedValue(undefined);
  Object.assign(service, {
    appendLog,
    manifests: { findByProjectAndHash: async () => ({ manifest_yaml: 'services: {}', git_sha: null }) },
  });
  const messages = () => appendLog.mock.calls.filter(([, type]) => type === 'status').map(([, , content]) => content.message);
  const run = () => (service as unknown as { handleJob: (...args: unknown[]) => Promise<unknown> })
    .handleJob('att_1', 'proj_1', { env_name: 'prod', service: 'check', manifest_hash: 'hash', timeout: 3600 });
  return { appendLog, messages, run };
}

describe('ActionExecutorService.handleJob', () => {
  afterEach(() => vi.useRealTimers());

  it('logs every five minutes that a job service is still running, and stops when it ends', async () => {
    vi.useFakeTimers();
    let end!: (result: unknown) => void;
    const { messages, run } = setup(() => new Promise((resolve) => { end = resolve; }));
    const done = run();

    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect(messages()).toEqual([
      'Running job service check in prod',
      'Job service check is still running after 5 minutes',
      'Job service check is still running after 10 minutes',
      'Job service check is still running after 15 minutes',
    ]);

    end({ jobName: 'prod-check', success: true, exitCode: 0, logs: null });
    await done;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(messages()).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops when the job service fails, and does not fail because a line could not be logged', async () => {
    vi.useFakeTimers();
    let fail!: (error: Error) => void;
    const { appendLog, run } = setup(() => new Promise((_, reject) => { fail = reject; }));
    const done = run();
    await vi.advanceTimersByTimeAsync(0);
    appendLog.mockRejectedValue(new Error('no database'));
    await vi.advanceTimersByTimeAsync(6 * 60_000);

    fail(new Error('the pod is gone'));
    await expect(done).rejects.toThrow('the pod is gone');
    expect(vi.getTimerCount()).toBe(0);
  });
});
