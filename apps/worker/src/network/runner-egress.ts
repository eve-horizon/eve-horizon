/**
 * The dispatch hook for egress.default_deny: before a runner pod starts, the
 * project's runner policies are brought in line with its profile, so a
 * claimed pod meets its project's allow (or, under `audit` and `legacy`, the
 * allow-all companion) the moment it carries the project label.
 *
 * The worker's NetworkModule registers the live instance at startup; until
 * then (and in unit tests that build services directly) the hook does
 * nothing. It fails the job for egress.allow_hosts at `strict` with no
 * provider, and for a project under either strict egress rule whose runner
 * policies could not be written (the pod would meet an older, possibly
 * wider set) on two tries a short wait apart, so a passing API error does
 * not cost the attempt. Under `audit` and `legacy` a failure is logged and
 * the job goes on: the static `eve-runner-deny` still holds it to DNS and
 * the API where no project set exists.
 */

export interface RunnerEgress {
  ensureRunnersForDispatch(projectId: string): Promise<unknown>;
  runnerEgressStrict?(projectId: string): Promise<boolean>;
}

let registered: RunnerEgress | null = null;

export function registerRunnerEgress(egress: RunnerEgress | null): void {
  registered = egress;
}

/**
 * Whether a project's runner pods are held to its own runner policies under
 * a strict egress rule (egress.default_deny or egress.allow_hosts). Those
 * policies select pods by project label, so such a job must not take a warm
 * pod, which gets the label only when claimed. A profile that cannot be read
 * counts as strict: a fresh pod costs a few seconds, a late label the job.
 */
export async function runnerEgressIsStrict(projectId: string | null | undefined): Promise<boolean> {
  if (!registered?.runnerEgressStrict || !projectId) return false;
  return registered.runnerEgressStrict(projectId).catch(() => true);
}

/** Errors that refuse the job rather than being logged. */
const REFUSALS = new Set(['EgressProviderMissingError', 'RunnerEgressSyncError']);

/** A strict project's runner policies that could not be written are tried once more, after this wait. */
export const RUNNER_EGRESS_RETRY_DELAY_MS = 1_000;

/**
 * Returns the refusal when the job must not run: egress.allow_hosts is
 * `strict` and no provider can allow its hosts (EgressProviderMissingError),
 * or a strict project's runner policies could not be written
 * (RunnerEgressSyncError). Any other failure is logged and the job goes on.
 */
export async function ensureRunnerEgress(projectId: string | null | undefined): Promise<string | undefined> {
  if (!registered || !projectId) return undefined;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await registered.ensureRunnersForDispatch(projectId);
      return undefined;
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      const message = error instanceof Error ? error.message : String(error);
      if (name === 'RunnerEgressSyncError' && attempt === 1) {
        console.warn(`[runner-egress] ${message}; trying once more in ${RUNNER_EGRESS_RETRY_DELAY_MS} ms`);
        await new Promise((resolve) => setTimeout(resolve, RUNNER_EGRESS_RETRY_DELAY_MS));
        continue;
      }
      if (REFUSALS.has(name)) return message;
      console.warn(
        `[runner-egress] Could not bring the runner egress policies of project ${projectId} in line with its profile: ${message}`,
      );
      return undefined;
    }
  }
}
