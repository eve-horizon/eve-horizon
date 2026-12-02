import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createRunnerInboundKey, type RunnerResultReport } from '@eve/shared';
import { createRunnerApp } from './runner.app.js';
import type { RunnerExecutor } from './runner.executor.js';
import type { RunnerSelfCheck } from './runner-self-check.js';

/**
 * The self-check runs while the runner prepares the job, not before it: its
 * probes wait out their timeout on a dropped connection, and that wait now
 * overlaps the secrets fetch and checkout. Job code still starts only once
 * the check is recorded (the executor awaits `beforeJobCode` before workspace
 * hooks and the harness), and the runner fails closed: a check that refused
 * the job, or could not be recorded, is the result whatever the executor did.
 */
const PLATFORM = ['DATABASE_URL', 'EVE_INTERNAL_API_KEY', 'EVE_INTERNAL_CORE_KEY', 'EVE_RUNNER_SELF_TERMINATE'];
const saved = Object.fromEntries([...PLATFORM, 'EVE_RUNNER_INBOUND_KEY_SHA256'].map((k) => [k, process.env[k]]));
const inbound = createRunnerInboundKey();
const fetchMock = vi.fn(async (_url: string, _init?: { body?: string }) => new Response(null, { status: 201 }));
const apps: NestFastifyApplication[] = [];

const submit = {
  kind: 'agent',
  job_id: 'shop-1',
  attempt_id: 'att-a',
  project_id: 'proj_shop',
  job_token: 'job-token-a',
  api_url: 'http://eve-api.test',
  self_check: 'enforce',
  agent: { invocation: { jobId: 'shop-1', attemptId: 'att-a', projectId: 'proj_shop', text: 'hello' }, secrets: [] },
};

const refused: RunnerResultReport = { success: false, exit_code: 1, error_code: 'egress_not_enforced', error: 'egress policy not enforced' };

beforeEach(() => {
  for (const key of PLATFORM) delete process.env[key];
  process.env.EVE_RUNNER_INBOUND_KEY_SHA256 = inbound.sha256;
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.unstubAllGlobals();
  fetchMock.mockClear();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function runner(executor: RunnerExecutor, selfCheck: RunnerSelfCheck) {
  const app = await createRunnerApp({ executor, selfCheck, logger: false });
  apps.push(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const res = await app.getHttpAdapter().getInstance().inject({
    method: 'POST', url: '/runner/submit', headers: { 'x-eve-runner-key': inbound.key }, payload: submit,
  });
  expect(res.statusCode).toBe(202);
}

async function pushedResult(): Promise<RunnerResultReport> {
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith('http://eve-api.test/jobs/shop-1/attempts/att-a/runner/result', expect.anything()));
  const call = fetchMock.mock.calls.find(([url]) => url.endsWith('/runner/result'))!;
  return JSON.parse(String(call[1]?.body));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('the self-check beside the preparation', () => {
  it('prepares the job while the check runs, and starts job code only once it is recorded', async () => {
    const check = deferred<RunnerResultReport | null>();
    const steps: string[] = [];
    const executor: RunnerExecutor = {
      run: async (_submit, _client, opts) => {
        steps.push('prepare');
        const refusal = await opts?.beforeJobCode?.();
        if (refusal) return refusal;
        steps.push('job code');
        return { success: true, exit_code: 0, result_text: 'done' };
      },
    };
    await runner(executor, () => check.promise);

    await vi.waitFor(() => expect(steps).toEqual(['prepare']));
    await new Promise((r) => setTimeout(r, 20));
    expect(steps).toEqual(['prepare']);
    expect(fetchMock).not.toHaveBeenCalled();

    check.resolve(null);
    expect(await pushedResult()).toMatchObject({ success: true, result_text: 'done' });
    expect(steps).toEqual(['prepare', 'job code']);
  });

  it('refuses the job at the gate when the check refuses it', async () => {
    const steps: string[] = [];
    const executor: RunnerExecutor = {
      run: async (_submit, _client, opts) => {
        const refusal = await opts?.beforeJobCode?.();
        if (refusal) return refusal;
        steps.push('job code');
        return { success: true, exit_code: 0 };
      },
    };
    await runner(executor, async () => refused);
    expect(await pushedResult()).toMatchObject({ success: false, error_code: 'egress_not_enforced' });
    expect(steps).toEqual([]);
  });

  it('fails closed: a refusal is the result even when the executor reports success', async () => {
    const executor: RunnerExecutor = { run: async () => ({ success: true, exit_code: 0, result_text: 'done' }) };
    await runner(executor, async () => refused);
    expect(await pushedResult()).toMatchObject({ success: false, error_code: 'egress_not_enforced' });
  });

  it('fails closed when the executor stops before the gate and the check could not be recorded', async () => {
    const notRecorded: RunnerResultReport = { success: false, exit_code: 1, error_code: 'self_check_not_recorded', error: 'not recorded' };
    const executor: RunnerExecutor = { run: async () => { throw new Error('checkout failed'); } };
    await runner(executor, async () => notRecorded);
    expect(await pushedResult()).toMatchObject({ success: false, error_code: 'self_check_not_recorded' });
  });

  it('turns a check that throws into a job that did not run', async () => {
    const steps: string[] = [];
    const executor: RunnerExecutor = {
      run: async (_submit, _client, opts) => {
        const refusal = await opts?.beforeJobCode?.();
        if (refusal) return refusal;
        steps.push('job code');
        return { success: true, exit_code: 0 };
      },
    };
    await runner(executor, async () => { throw new Error('probe crashed'); });
    const result = await pushedResult();
    expect(result).toMatchObject({ success: false, error_code: 'self_check_not_recorded' });
    expect(result.error).toContain('probe crashed');
    expect(steps).toEqual([]);
  });

  it('reports a refusal at once, without waiting for a preparation that stalls', async () => {
    const executor: RunnerExecutor = { run: () => new Promise(() => undefined) };
    await runner(executor, async () => refused);
    expect(await pushedResult()).toMatchObject({ success: false, error_code: 'egress_not_enforced' });
  });

  it("keeps the executor's own failure when the check passed", async () => {
    const executor: RunnerExecutor = { run: async () => ({ success: false, exit_code: 2, error: 'harness failed' }) };
    await runner(executor, async () => null);
    expect(await pushedResult()).toMatchObject({ success: false, exit_code: 2, error: 'harness failed' });
  });
});
