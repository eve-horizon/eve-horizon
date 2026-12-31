import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RecoveryService } from './recovery.service';

const NOW = new Date('2026-01-01T12:00:00Z');
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

/** Which of these running attempts the watchdog ends, and why. */
async function ended(candidate: Record<string, unknown>) {
  const db = vi.fn(async () => [{
    attempt_id: 'att_1',
    job_id: 'job_1',
    execution_type: 'action',
    action_type: 'job',
    action_input: null,
    script_timeout_seconds: null,
    hints: {},
    last_log_at: minutesAgo(1),
    ...candidate,
  }]);
  const recovery = new RecoveryService(...([db, new Map(), {}, vi.fn(), vi.fn(), vi.fn()] as unknown as ConstructorParameters<typeof RecoveryService>)) as any;
  const fail = vi.spyOn(recovery, 'failRunningAttemptFromWatchdog').mockResolvedValue(undefined);
  await recovery.recoverStaleRunningAttempts();
  return fail.mock.calls.map(([, health]: any) => health.errorCode);
}

describe('RecoveryService.recoverStaleRunningAttempts', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    for (const name of ['EVE_ORCH_STALE_RUNNING_SECONDS', 'EVE_ORCH_STALE_IDLE_SECONDS', 'EVE_ORCH_TIMEOUT_GRACE_SECONDS']) vi.stubEnv(name, '');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('leaves a job service that is within its own timeout, and logs that it is still running', async () => {
    expect(await ended({ action_input: { timeout: 3600 }, started_at: minutesAgo(50) })).toEqual([]);
  });

  it('ends one whose worker is gone: it has logged nothing for fifteen minutes', async () => {
    expect(await ended({ action_input: { timeout: 3600 }, started_at: minutesAgo(50), last_log_at: minutesAgo(16) })).toEqual(['attempt_stale']);
  });

  it('ends one that the worker should have ended long since', async () => {
    expect(await ended({ action_input: { timeout: 3600 }, started_at: minutesAgo(125) })).toEqual(['attempt_timeout']);
    expect(await ended({ started_at: minutesAgo(31) })).toEqual(['attempt_timeout']);
  });

  it('holds a script and a run action to their own timeouts too', async () => {
    expect(await ended({ execution_type: 'script', action_type: null, script_timeout_seconds: 7200, started_at: minutesAgo(100) })).toEqual([]);
    expect(await ended({ action_type: 'run', action_input: { timeout_seconds: 7200 }, started_at: minutesAgo(100) })).toEqual([]);
  });

  it('goes by the hint of an agent job, and by thirty minutes without one', async () => {
    const agent = { execution_type: 'agent', action_type: null };
    expect(await ended({ ...agent, hints: { timeout_seconds: 7200 }, started_at: minutesAgo(100) })).toEqual([]);
    expect(await ended({ ...agent, started_at: minutesAgo(31) })).toEqual(['attempt_timeout']);
  });
});
