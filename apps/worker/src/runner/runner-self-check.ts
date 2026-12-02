import { connect } from 'node:net';
import { RunnerApiError, type RunnerApiClient, type RunnerResultReport, type RunnerSubmit } from '@eve/shared';

export const RUNNER_SELF_CHECK = 'RUNNER_SELF_CHECK';

/**
 * Runs while the runner prepares the job; nothing the project controls starts
 * until it resolves. Returns a failed result to refuse the job.
 */
export type RunnerSelfCheck = (submit: RunnerSubmit, client: Pick<RunnerApiClient, 'updateRuntimeMeta'>) => Promise<RunnerResultReport | null>;

const METADATA_HOST = '169.254.169.254';

/**
 * Whether a TCP connection to host:port opens within the timeout. The check
 * runs beside the job's preparation, so the event loop can be busy when the
 * timer fires: a connect that completed meanwhile is still waiting to be
 * polled. The timeout therefore gives the loop one more turn before it
 * answers "unreachable", so a busy loop cannot hide a reachable host.
 */
export function tcpReachable(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    let settled = false;
    const done = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(reachable);
    };
    socket.setTimeout(timeoutMs, () => setImmediate(() => done(false)));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * The runner's egress self-check (rule isolation.runner_mode). As the job
 * arrives, while the runner fetches its secrets and checks out its workspace,
 * it opens TCP connections to the metadata server (169.254.169.254:80) and
 * the Kubernetes API (KUBERNETES_SERVICE_HOST:443); a dropped connection
 * waits out the probe timeout, so this overlaps that preparation instead of
 * delaying it. The result goes to the attempt's runtime_meta.self_check,
 * which the API takes once. It is always written before job code starts
 * (workspace hooks, the harness), `off` (or no mode) included, so job code,
 * which holds the same token, finds the slot taken; when the write fails the
 * job does not run. A network error or a 5xx
 * is retried (three times, backing off); a 409 on a retry means an earlier write landed (job
 * code cannot have run yet), so it counts as recorded. Under `enforce` (the
 * project's strict profile) a connection that opens fails the job with
 * "egress policy not enforced"; under `audit` the job runs; `off` skips the
 * connections.
 */
export function egressSelfCheck(opts: {
  probe?: (host: string, port: number) => Promise<boolean>;
  kubernetesHost?: string;
  /**
   * Waits before each retry of the write. A just-claimed warm pod can lose
   * its way to the API for a moment: three retries ride that out, where one
   * retry after 1 s did not always. Each try is capped by `tryTimeoutMs`, so
   * the whole write takes at most about 4 x 5 s + 3.5 s.
   */
  retryDelaysMs?: readonly number[];
  tryTimeoutMs?: number;
} = {}): RunnerSelfCheck {
  const probe = opts.probe ?? tcpReachable;
  const retryDelaysMs = opts.retryDelaysMs ?? [500, 1000, 2000];
  const tryTimeoutMs = opts.tryTimeoutMs ?? 5000;
  const record = async (client: Pick<RunnerApiClient, 'updateRuntimeMeta'>, report: Record<string, unknown>) => {
    const started = Date.now();
    for (let attempt = 0; ; attempt++) {
      const tryStarted = Date.now();
      try {
        await client.updateRuntimeMeta({ self_check: report }, { timeoutMs: tryTimeoutMs });
        return;
      } catch (err) {
        // A refusal (4xx) is final, a 409 on the first write included: something
        // else wrote the slot. A 409 on a retry means an earlier write landed
        // after all; no job code has run to take the slot.
        if (err instanceof RunnerApiError && err.status < 500) {
          if (attempt > 0 && err.status === 409) return;
          throw err;
        }
        const failure = `${describeFailure(err)} after ${Date.now() - tryStarted} ms`;
        if (attempt >= retryDelaysMs.length) {
          throw new Error(`${failure}; ${attempt + 1} tries over ${Date.now() - started} ms`);
        }
        console.warn(`[runner] Recording the self-check failed (${failure}); retry ${attempt + 1} of ${retryDelaysMs.length}`);
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
      }
    }
  };
  return async (submit, client) => {
    const mode = submit.self_check ?? 'off';
    let metadata = false;
    let kubernetes = false;
    if (mode !== 'off') {
      const kubernetesHost = opts.kubernetesHost ?? process.env.KUBERNETES_SERVICE_HOST ?? 'kubernetes.default.svc';
      [metadata, kubernetes] = await Promise.all([probe(METADATA_HOST, 80), probe(kubernetesHost, 443)]);
    }
    const checkedAt = new Date().toISOString();
    const report = mode === 'off'
      ? { mode, checked_at: checkedAt }
      : { mode, metadata_reachable: metadata, kubernetes_reachable: kubernetes, checked_at: checkedAt };
    try {
      await record(client, report);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`[runner] Failed to record the self-check: ${reason}`);
      return {
        success: false,
        exit_code: 1,
        error_code: 'self_check_not_recorded',
        error: `The runner could not record its self-check (${reason}), so the job did not run.`,
      };
    }
    if (mode !== 'enforce' || (!metadata && !kubernetes)) return null;
    const reachable = [metadata ? 'the metadata server' : null, kubernetes ? 'the Kubernetes API' : null].filter(Boolean).join(' and ');
    return {
      success: false,
      exit_code: 1,
      error_code: 'egress_not_enforced',
      error: `egress policy not enforced: this runner pod can reach ${reachable}. The job did not run.`,
    };
  };
}

/**
 * An error and its cause: fetch rejects with a bare "fetch failed" and keeps
 * the reason (ENOTFOUND, ECONNREFUSED, ECONNRESET, a connect timeout) in
 * `cause`, which is what tells a DNS, endpoint or network blip apart.
 */
export function describeFailure(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: { code?: unknown; message?: unknown } }).cause;
  const detail = cause?.code ?? cause?.message;
  return detail ? `${err.message}: ${String(detail)}` : err.message;
}
