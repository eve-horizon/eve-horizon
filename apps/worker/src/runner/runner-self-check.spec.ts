import { describe, expect, it, vi } from 'vitest';
import { RunnerApiError } from '@eve/shared';
import { egressSelfCheck } from './runner-self-check.js';

/**
 * Before a runner uses its job's token it checks that the metadata server
 * and the Kubernetes API are out of reach. Under enforce (the project's
 * strict isolation.runner_mode) a reachable one fails the job; under audit
 * it is recorded and the job runs; off skips the check.
 */
const submit = (mode: 'enforce' | 'audit' | 'off' | undefined) => ({
  kind: 'agent' as const, job_id: 'shop-1', attempt_id: 'att-1', project_id: 'proj_shop',
  job_token: 't', api_url: 'http://api.test', self_check: mode,
});

function client() {
  return { updateRuntimeMeta: vi.fn(async (_meta?: unknown, _opts?: { timeoutMs?: number }) => undefined), appendLogs: vi.fn(async () => undefined) };
}

describe('runner egress self-check', () => {
  it('fails the job under enforce when the metadata server answers', async () => {
    const probe = vi.fn(async (host: string) => host === '169.254.169.254');
    const c = client();
    const refusal = await egressSelfCheck({ probe, kubernetesHost: '10.0.0.1' })(submit('enforce'), c as never);
    expect(refusal).toMatchObject({ success: false, error: expect.stringMatching(/egress policy not enforced/) });
    expect(c.updateRuntimeMeta).toHaveBeenCalledWith({ self_check: expect.objectContaining({ metadata_reachable: true, kubernetes_reachable: false, mode: 'enforce' }) }, { timeoutMs: 5000 });
  });

  it('fails the job under enforce when the Kubernetes API answers', async () => {
    const probe = vi.fn(async (host: string, port: number) => host === '10.0.0.1' && port === 443);
    const refusal = await egressSelfCheck({ probe, kubernetesHost: '10.0.0.1' })(submit('enforce'), client() as never);
    expect(refusal?.error).toMatch(/egress policy not enforced/);
  });

  it('lets the job run when both are out of reach', async () => {
    const probe = vi.fn(async () => false);
    expect(await egressSelfCheck({ probe, kubernetesHost: '10.0.0.1' })(submit('enforce'), client() as never)).toBeNull();
    expect(probe).toHaveBeenCalledWith('169.254.169.254', 80);
    expect(probe).toHaveBeenCalledWith('10.0.0.1', 443);
  });

  it('records but runs under audit, and skips the check when off', async () => {
    const probe = vi.fn(async () => true);
    const c = client();
    expect(await egressSelfCheck({ probe, kubernetesHost: '10.0.0.1' })(submit('audit'), c as never)).toBeNull();
    expect(c.updateRuntimeMeta).toHaveBeenCalledWith({ self_check: expect.objectContaining({ mode: 'audit', metadata_reachable: true }) }, { timeoutMs: 5000 });
    probe.mockClear();
    expect(await egressSelfCheck({ probe, kubernetesHost: '10.0.0.1' })(submit('off'), client() as never)).toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });

  it('records the mode before job code runs when the check is off or unset, so job code has no slot to fill', async () => {
    const probe = vi.fn(async () => true);
    for (const mode of ['off', undefined] as const) {
      const c = client();
      expect(await egressSelfCheck({ probe, kubernetesHost: '10.0.0.1' })(submit(mode), c as never)).toBeNull();
      expect(c.updateRuntimeMeta).toHaveBeenCalledWith({ self_check: expect.objectContaining({ mode: 'off' }) }, { timeoutMs: 5000 });
    }
    expect(probe).not.toHaveBeenCalled();
  });

  it('retries the write on a network error or a 5xx, and runs the job when a retry lands', async () => {
    for (const first of [new TypeError('fetch failed'), new RunnerApiError('runner runtime-meta failed [503]: ', 503)]) {
      const c = client();
      c.updateRuntimeMeta.mockRejectedValueOnce(first);
      const check = egressSelfCheck({ probe: async () => false, kubernetesHost: '10.0.0.1', retryDelaysMs: [0, 0, 0] });
      expect(await check(submit('enforce'), c as never), first.message).toBeNull();
      expect(c.updateRuntimeMeta).toHaveBeenCalledTimes(2);
    }
  });

  it('takes a 409 on the retry as the first write having landed, since job code cannot have run yet', async () => {
    const c = client();
    c.updateRuntimeMeta
      .mockRejectedValueOnce(new RunnerApiError('runner runtime-meta failed [502]: ', 502))
      .mockRejectedValueOnce(new RunnerApiError('runner runtime-meta failed [409]: already reported', 409));
    expect(await egressSelfCheck({ probe: async () => false, kubernetesHost: '10.0.0.1', retryDelaysMs: [0, 0, 0] })(submit('audit'), c as never)).toBeNull();
    // The check's own result still decides under enforce.
    const reachable = client();
    reachable.updateRuntimeMeta
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(new RunnerApiError('runner runtime-meta failed [409]: already reported', 409));
    const refusal = await egressSelfCheck({ probe: async () => true, kubernetesHost: '10.0.0.1', retryDelaysMs: [0, 0, 0] })(submit('enforce'), reachable as never);
    expect(refusal?.error_code).toBe('egress_not_enforced');
  });

  it('does not retry a refusal, nor accept a 409 on the first write, and fails when every retry fails', async () => {
    for (const status of [409, 400, 403]) {
      const c = client();
      c.updateRuntimeMeta.mockRejectedValue(new RunnerApiError(`runner runtime-meta failed [${status}]: `, status));
      const refusal = await egressSelfCheck({ probe: async () => false, kubernetesHost: '10.0.0.1', retryDelaysMs: [0, 0, 0] })(submit('audit'), c as never);
      expect(refusal?.error_code, String(status)).toBe('self_check_not_recorded');
      expect(c.updateRuntimeMeta).toHaveBeenCalledTimes(1);
    }
    const c = client();
    c.updateRuntimeMeta.mockRejectedValue(new RunnerApiError('runner runtime-meta failed [503]: ', 503));
    const refusal = await egressSelfCheck({ probe: async () => false, kubernetesHost: '10.0.0.1', retryDelaysMs: [0, 0, 0] })(submit('off'), c as never);
    expect(refusal?.error_code).toBe('self_check_not_recorded');
    expect(c.updateRuntimeMeta).toHaveBeenCalledTimes(4);
  });

  it('rides out a blip longer than one retry: two network errors, then the write lands', async () => {
    const c = client();
    c.updateRuntimeMeta
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await egressSelfCheck({ probe: async () => false, kubernetesHost: '10.0.0.1', retryDelaysMs: [0, 0, 0] })(submit('enforce'), c as never)).toBeNull();
    expect(c.updateRuntimeMeta).toHaveBeenCalledTimes(3);
  });

  it.each(['enforce', 'audit', 'off'] as const)('fails the job under %s when the self-check cannot be recorded', async (mode) => {
    const probe = vi.fn(async () => false);
    const c = client();
    c.updateRuntimeMeta.mockRejectedValue(new RunnerApiError('runner runtime-meta failed [409]: already reported', 409));
    const refusal = await egressSelfCheck({ probe, kubernetesHost: '10.0.0.1' })(submit(mode), c as never);
    expect(refusal).toMatchObject({ success: false, error_code: 'self_check_not_recorded', error: expect.stringMatching(/could not record its self-check/) });
  });

  it('waits 0.5, 1 and 2 s between tries, each capped at 5 s, by default', async () => {
    vi.useFakeTimers();
    try {
      const c = client();
      const at: number[] = [];
      const timeouts: unknown[] = [];
      c.updateRuntimeMeta.mockImplementation(async (_meta?: unknown, opts?: { timeoutMs?: number }) => {
        at.push(Date.now());
        timeouts.push(opts?.timeoutMs);
        if (at.length < 4) throw new TypeError('fetch failed');
      });
      const t0 = Date.now();
      const result = egressSelfCheck({ probe: async () => false, kubernetesHost: '10.0.0.1' })(submit('audit'), c as never);
      await vi.runAllTimersAsync();
      expect(await result).toBeNull();
      expect(at.map((t) => t - t0)).toEqual([0, 500, 1500, 3500]);
      expect(timeouts).toEqual([5000, 5000, 5000, 5000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes a 409 on a later retry as an earlier write having landed', async () => {
    for (const errors of [[new TypeError('fetch failed'), new TypeError('fetch failed')], [503, 503, 503].map((st) => new RunnerApiError(`[${st}]`, st))]) {
      const c = client();
      for (const err of errors) c.updateRuntimeMeta.mockRejectedValueOnce(err);
      c.updateRuntimeMeta.mockRejectedValueOnce(new RunnerApiError('runner runtime-meta failed [409]: already reported', 409));
      expect(await egressSelfCheck({ probe: async () => false, kubernetesHost: '10.0.0.1', retryDelaysMs: [0, 0, 0] })(submit('audit'), c as never)).toBeNull();
    }
  });

  it('stops at once on a refusal after earlier network errors (a cancelled job gets 401)', async () => {
    const c = client();
    c.updateRuntimeMeta
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(new RunnerApiError('runner runtime-meta failed [401]: ', 401));
    const refusal = await egressSelfCheck({ probe: async () => false, kubernetesHost: '10.0.0.1', retryDelaysMs: [0, 0, 0] })(submit('audit'), c as never);
    expect(refusal?.error_code).toBe('self_check_not_recorded');
    expect(c.updateRuntimeMeta).toHaveBeenCalledTimes(2);
  });

  it('names the cause of a failed fetch, and the tries, when every try fails', async () => {
    const c = client();
    const err = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo EAI_AGAIN eve-api'), { code: 'EAI_AGAIN' }) });
    c.updateRuntimeMeta.mockRejectedValue(err);
    const refusal = await egressSelfCheck({ probe: async () => false, kubernetesHost: '10.0.0.1', retryDelaysMs: [0, 0, 0] })(submit('audit'), c as never);
    expect(c.updateRuntimeMeta).toHaveBeenCalledTimes(4);
    expect(refusal?.error).toMatch(/fetch failed: EAI_AGAIN after \d+ ms; 4 tries over \d+ ms/);
  });
});
