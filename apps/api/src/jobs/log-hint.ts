import { BadRequestException } from '@nestjs/common';

type Hints = Record<string, unknown> | null | undefined;

export const LOG_HINT_REFUSAL =
  "hints.log is set by a workflow in the project's manifest (workflows.<name>.hints.log), not by a request";

/**
 * `hints.log` says whether a job's log keeps content. It comes from the job's
 * workflow in the synced manifest, so no request may set it.
 */
export function refuseLogHint(hints: Hints): void {
  if (hints?.log !== undefined) throw new BadRequestException(LOG_HINT_REFUSAL);
}

/**
 * The hints a PATCH stores in place of the job's own: `log` stays as it is,
 * whether the request leaves it out or repeats it, and any other value is
 * refused.
 */
export function keepLogHint(current: Hints, next: Record<string, unknown>): Record<string, unknown> {
  if (next.log !== current?.log) refuseLogHint(next);
  return current?.log === undefined ? next : { ...next, log: current.log };
}
