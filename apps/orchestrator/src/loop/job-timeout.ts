import { readPositiveTimeoutSeconds } from '@eve/shared';

const DEFAULT_TIMEOUT_SECONDS = 1800;

/** What of a job says how long it may take. */
export type TimedJob = {
  hints: Record<string, unknown> | null;
  action_type: string | null;
  action_input: Record<string, unknown> | null;
  script_timeout_seconds: number | null;
};

/**
 * How long the orchestrator waits for the worker, in milliseconds. The poll,
 * the gates a job holds and the watchdog all go by this, so none of them ends
 * a script, a `run` or a `job` that is still within its own timeout.
 *
 * The worker holds a script, a `run` action and a `job` action to their own
 * timeout, and says so when it ends one. So this comes a little later.
 */
export function resolveWorkerPollTimeoutMs(job: TimedJob, executionType: string): number {
  const hintTimeoutSeconds = readPositiveTimeoutSeconds(job.hints?.timeout_seconds);

  if (executionType === 'script') {
    const scriptTimeoutSeconds =
      readPositiveTimeoutSeconds(job.script_timeout_seconds) ??
      hintTimeoutSeconds ??
      DEFAULT_TIMEOUT_SECONDS;
    return scriptTimeoutSeconds * 1000 + 60_000;
  }

  if (executionType === 'action' && (job.action_type === 'run' || job.action_type === 'job')) {
    const actionInput = job.action_input ?? {};
    const actionTimeoutSeconds =
      readPositiveTimeoutSeconds(actionInput.timeout_seconds) ??
      readPositiveTimeoutSeconds(actionInput.timeout);

    if (job.action_type === 'run') {
      return (actionTimeoutSeconds ?? hintTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000 + 60_000;
    }
    if (actionTimeoutSeconds) {
      // A job service may wait that long for a service it depends on, and then run for as long again.
      return Math.max(DEFAULT_TIMEOUT_SECONDS * 1000, actionTimeoutSeconds * 2 * 1000 + 60_000);
    }
  }

  return (hintTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
}
