import { afterEach, describe, expect, it, vi } from 'vitest';
import { positiveMs, runInRunnerPod, runnerApiUrl, type RunnerPodBackend } from './runner-dispatch.js';

/**
 * The worker records a runner attempt only once the runner's pushed result
 * exists and its pod has ended. A pod that ends with no result fails the
 * attempt. The pod is removed whatever happens.
 */
const submit = {
  kind: 'agent' as const,
  job_id: 'shop-1',
  attempt_id: 'att-a',
  project_id: 'proj_shop',
  job_token: 'job-token-a',
  api_url: 'http://eve-api.test',
};
const RESULT = { success: true, exit_code: 0, result_text: 'done', token_input: 3, token_output: 5 };

function backend(endedAfter: number | null, events: string[]): RunnerPodBackend & { calls: { ended: number } } {
  const calls = { ended: 0 };
  return {
    calls,
    start: vi.fn(async () => { events.push('start'); return { ip: '10.0.0.5', podName: 'eve-runner-att-a', namespace: 'eve-runners' }; }),
    podEnded: vi.fn(async () => {
      calls.ended += 1;
      const ended = endedAfter !== null && calls.ended >= endedAfter;
      events.push(`ended:${ended}`);
      return ended;
    }),
    stop: vi.fn(async () => { events.push('stop'); }),
  };
}

function deps(b: RunnerPodBackend, results: Array<typeof RESULT | null>, events: string[]) {
  let reads = 0;
  return {
    backend: b,
    submit: vi.fn(async () => { events.push('submit'); }),
    readResult: vi.fn(async () => {
      const value = results[Math.min(reads, results.length - 1)];
      reads += 1;
      events.push(`result:${value ? 'yes' : 'no'}`);
      return value;
    }),
    sleep: vi.fn(async () => undefined),
  };
}

describe('runner dispatch', () => {
  it('returns the result only after the pod has ended', async () => {
    const events: string[] = [];
    const b = backend(4, events);
    const d = deps(b, [null, RESULT], events);

    const outcome = await runInRunnerPod(submit, d, { inboundKey: 'k', pollMs: 1, resultGraceMs: 1000 });

    expect(outcome).toMatchObject({ attemptId: 'att-a', success: true, exitCode: 0, resultText: 'done', tokenInput: 3, tokenOutput: 5 });
    const firstResult = events.indexOf('result:yes');
    const podEnd = events.indexOf('ended:true');
    expect(firstResult).toBeGreaterThan(-1);
    expect(podEnd).toBeGreaterThan(firstResult);
    expect(events.at(-1)).toBe('stop');
    expect(d.submit).toHaveBeenCalledWith('10.0.0.5', submit, 'k', undefined, expect.objectContaining({ dispatch: expect.any(Number) }));
  });

  it('reports where the start-up went once the runner has accepted the job, and a failed report costs nothing', async () => {
    const events: string[] = [];
    const b = backend(1, events);
    (b.start as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      events.push('start');
      return { ip: '10.0.0.5', podName: 'p', namespace: 'eve-runners', startup: { backend: 'sandbox', pod: null, createRequested: 1_010, created: 1_020, readySeen: 1_200 } };
    });
    const d = deps(b, [RESULT], events);
    const submitWithHealth = vi.fn(async (_ip: string, _body: unknown, _key: string, _signal?: AbortSignal, marks?: { health?: number }) => {
      events.push('submit');
      if (marks) marks.health = 1_210;
    });
    const seen: Array<Record<string, unknown>> = [];
    const outcome = await runInRunnerPod(submit, { ...d, submit: submitWithHealth }, {
      inboundKey: 'k', pollMs: 1, dispatchAt: 1_000,
      onSubmitted: async () => { events.push('submitted'); },
      onStartup: async (marks, startup) => { events.push('startup'); seen.push({ marks, startup }); throw new Error('database away'); },
    });
    expect(outcome.success).toBe(true);
    expect(events.slice(0, 4)).toEqual(['start', 'submit', 'submitted', 'startup']);
    expect(seen[0]).toMatchObject({
      marks: { dispatch: 1_000, createRequested: 1_010, created: 1_020, readySeen: 1_200, health: 1_210, submitted: expect.any(Number) },
      startup: { backend: 'sandbox' },
    });
  });

  it('fails the attempt when the pod ends with no result', async () => {
    const events: string[] = [];
    const b = backend(2, events);
    const d = deps(b, [null], events);

    const outcome = await runInRunnerPod(submit, d, { inboundKey: 'k', pollMs: 1 });

    expect(outcome).toMatchObject({ attemptId: 'att-a', success: false });
    expect(outcome.error).toMatch(/ended without a result/);
    expect(b.stop).toHaveBeenCalled();
  });

  it('removes a pod that outlives its result, then returns once it has gone', async () => {
    const events: string[] = [];
    let stopped = false;
    const b: RunnerPodBackend = {
      start: vi.fn(async () => ({ ip: '10.0.0.5', podName: 'p', namespace: 'eve-runners' })),
      podEnded: vi.fn(async () => { events.push(`ended:${stopped}`); return stopped; }),
      stop: vi.fn(async () => { stopped = true; events.push('stop'); }),
    };
    const d = deps(b, [RESULT], events);
    let clock = 0;

    const outcome = await runInRunnerPod(submit, { ...d, now: () => (clock += 500) }, { inboundKey: 'k', pollMs: 1, resultGraceMs: 2000 });

    expect(outcome.success).toBe(true);
    expect(events.indexOf('stop')).toBeLessThan(events.lastIndexOf('ended:true'));
  });

  it('fails and removes the pod when the submit is refused', async () => {
    const events: string[] = [];
    const b = backend(1, events);
    const d = { ...deps(b, [null], events), submit: vi.fn(async () => { throw new Error('Runner submit failed: 401'); }) };

    const outcome = await runInRunnerPod(submit, d, { inboundKey: 'k', pollMs: 1 });

    expect(outcome).toMatchObject({ success: false });
    expect(outcome.error).toMatch(/401/);
    expect(b.stop).toHaveBeenCalled();
  });
});

describe('the API URL a runner reports to', () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is EVE_API_APP_URL's default (the cluster name on the public port), never the worker's own EVE_API_URL", () => {
    vi.stubEnv('EVE_API_URL', 'http://eve-api:4791');
    vi.stubEnv('EVE_API_APP_URL', '');
    expect(runnerApiUrl()).toBe('http://eve-api.eve.svc.cluster.local:4701');
  });

  it('qualifies a short host name with the platform namespace, as the deployer does for apps', () => {
    vi.stubEnv('EVE_API_URL', 'http://eve-api:4791');
    vi.stubEnv('EVE_API_APP_URL', 'http://eve-api:4701');
    expect(runnerApiUrl()).toBe('http://eve-api.eve.svc.cluster.local:4701');
    vi.stubEnv('EVE_API_APP_URL', 'https://api.eve.example');
    expect(runnerApiUrl()).toBe('https://api.eve.example');
  });
});

describe('millisecond settings', () => {
  it('takes whole milliseconds or a duration, and falls back on anything else', () => {
    expect(positiveMs('3000', 5000)).toBe(3000);
    expect(positiveMs('5s', 1)).toBe(5000);
    expect(positiveMs('250ms', 1)).toBe(250);
    for (const bad of [undefined, '', '  ', '0', 'soon', '-5', '5 s']) expect(positiveMs(bad, 5000)).toBe(5000);
  });
});
