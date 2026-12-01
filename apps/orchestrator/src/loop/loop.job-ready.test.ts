import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB_READY_CHANNEL, LoopService } from './loop.service';

type Notify = (payload: string) => void;
type OnListen = () => void;

/** The parts of the service these tests drive or watch. */
type Internals = {
  logger: Record<'log' | 'warn' | 'error' | 'debug', ReturnType<typeof vi.fn>>;
  tickCount: number;
  limiter: { limit: number; inFlight: number; tryAcquire(): boolean };
  recovery: {
    recoverOrphanedJobs(): Promise<void>;
    recoverAttemptInitTimeouts(): Promise<void>;
    recoverAttemptStartupTimeouts(): Promise<void>;
    recoverStaleRunningAttempts(): Promise<void>;
    recoverActiveJobsWithTerminatedAttempts(): Promise<void>;
  };
  listenForJobReady(): Promise<void>;
  requestTick(): void;
  tick(): Promise<void>;
  claimAvailableWork(): Promise<void>;
  dispatchJob(claimed: unknown): Promise<void>;
  processJob(claimed: unknown): Promise<void>;
  recoverCompletedAttempts(): Promise<void>;
  sweepZombieWorkflowRoots(): Promise<void>;
  reconcileOrphanedPipelineRuns(): Promise<void>;
  processWakeOnConditions(): Promise<void>;
  claimNextPipelineRun(): Promise<unknown>;
  claimNextJobWithBudgetCheck(jobs: unknown): Promise<unknown>;
  claimNextAssignedJobWithBudgetCheck(jobs: unknown): Promise<unknown>;
};

const LOOP_INTERVAL_MS = 2000;

/** Lets every pass already asked for run to the end (all mocks resolve at once). */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A database whose LISTEN behaves as the client's does: it calls onlisten
 * once listening, and hands back an unlisten function. `notify` delivers a
 * notification; `listenAgain` replays the client listening anew after its
 * connection dropped.
 */
function listeningDb() {
  let onNotify: Notify | undefined;
  let onListen: OnListen | undefined;
  const unlisten = vi.fn(async () => undefined);
  const listen = vi.fn(async (_channel: string, notify: Notify, listening: OnListen) => {
    onNotify = notify;
    onListen = listening;
    listening();
    return { state: {}, unlisten };
  });
  return {
    db: { listen },
    listen,
    unlisten,
    notify: (payload: string) => onNotify!(payload),
    listenAgain: () => onListen!(),
  };
}

function loopWith(db: unknown): { service: LoopService; loop: Internals } {
  const service = new LoopService(db as never, {} as never);
  const loop = service as unknown as Internals;
  loop.logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { service, loop };
}

/** Stubs out every sweep a tick may run, so a test can count them. */
function stubSweeps(loop: Internals) {
  return {
    completed: vi.spyOn(loop, 'recoverCompletedAttempts').mockResolvedValue(undefined),
    initTimeouts: vi.spyOn(loop.recovery, 'recoverAttemptInitTimeouts').mockResolvedValue(undefined),
    startupTimeouts: vi.spyOn(loop.recovery, 'recoverAttemptStartupTimeouts').mockResolvedValue(undefined),
    staleRunning: vi.spyOn(loop.recovery, 'recoverStaleRunningAttempts').mockResolvedValue(undefined),
    terminated: vi.spyOn(loop.recovery, 'recoverActiveJobsWithTerminatedAttempts').mockResolvedValue(undefined),
    zombieRoots: vi.spyOn(loop, 'sweepZombieWorkflowRoots').mockResolvedValue(undefined),
    pipelineReconcile: vi.spyOn(loop, 'reconcileOrphanedPipelineRuns').mockResolvedValue(undefined),
    wakeOn: vi.spyOn(loop, 'processWakeOnConditions').mockResolvedValue(undefined),
  };
}

beforeEach(() => {
  vi.stubEnv('DATABASE_URL', 'postgres://eve@localhost:5432/eve');
  vi.stubEnv('ORCH_LOOP_INTERVAL_MS', String(LOOP_INTERVAL_MS));
  vi.stubEnv('ORCH_TUNER_ENABLED', 'false');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('claiming on job-ready notifications', () => {
  it('listens on the job-ready channel and runs a claim pass for each notification, without a tick', async () => {
    const pg = listeningDb();
    const { loop } = loopWith(pg.db);
    const claim = vi.spyOn(loop, 'claimAvailableWork').mockResolvedValue(undefined);
    const tick = vi.spyOn(loop, 'tick');

    await loop.listenForJobReady();
    await settle();
    claim.mockClear();

    pg.notify('job-1');
    await settle();
    expect(claim).toHaveBeenCalledTimes(1);

    pg.notify('job-2');
    await settle();
    expect(claim).toHaveBeenCalledTimes(2);

    expect(pg.listen).toHaveBeenCalledWith(JOB_READY_CHANNEL, expect.any(Function), expect.any(Function));
    expect(tick).not.toHaveBeenCalled();
    expect(loop.tickCount).toBe(0);
  });

  it('runs a claim pass when it starts listening, and again each time the client listens anew', async () => {
    const pg = listeningDb();
    const { loop } = loopWith(pg.db);
    const claim = vi.spyOn(loop, 'claimAvailableWork').mockResolvedValue(undefined);

    await loop.listenForJobReady();
    await settle();
    expect(claim).toHaveBeenCalledTimes(1);

    // The listening connection dropped and the client listened again:
    // anything sent in between was lost, so look for it now.
    pg.listenAgain();
    await settle();
    expect(claim).toHaveBeenCalledTimes(2);
  });

  it('serves notifications that arrive during a pass with one more pass', async () => {
    const pg = listeningDb();
    const { loop } = loopWith(pg.db);
    const claim = vi.spyOn(loop, 'claimAvailableWork').mockResolvedValue(undefined);
    await loop.listenForJobReady();
    await settle();
    claim.mockClear();

    let finishPass!: () => void;
    claim.mockImplementationOnce(() => new Promise<void>((resolve) => { finishPass = resolve; }));
    pg.notify('job-1');
    pg.notify('job-2');
    pg.notify('job-3');
    pg.notify('job-4');
    await settle();
    expect(claim).toHaveBeenCalledTimes(1);

    finishPass();
    await settle();
    expect(claim).toHaveBeenCalledTimes(2);
  });

  it('keeps claiming on the poll when LISTEN fails', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const listen = vi.fn(async () => {
      throw new Error('connection refused');
    });
    const { service, loop } = loopWith({ listen });
    vi.spyOn(loop.recovery, 'recoverOrphanedJobs').mockResolvedValue(undefined);
    const sweeps = stubSweeps(loop);
    const claim = vi.spyOn(loop, 'claimAvailableWork').mockResolvedValue(undefined);

    await service.onModuleInit();
    await settle();

    expect(loop.logger.warn).toHaveBeenCalledWith(expect.stringContaining(`LISTEN ${JOB_READY_CHANNEL} failed`));
    expect(claim).toHaveBeenCalledTimes(1); // the first tick, at start

    vi.advanceTimersByTime(LOOP_INTERVAL_MS);
    await settle();
    vi.advanceTimersByTime(LOOP_INTERVAL_MS);
    await settle();

    expect(claim).toHaveBeenCalledTimes(3);
    expect(loop.tickCount).toBe(3);
    // onModuleInit recovered completed attempts once before the first tick.
    expect(sweeps.completed).toHaveBeenCalledTimes(4);

    await service.onModuleDestroy();
  });

  it('stops listening on shutdown', async () => {
    const pg = listeningDb();
    const { service, loop } = loopWith(pg.db);
    vi.spyOn(loop.recovery, 'recoverOrphanedJobs').mockResolvedValue(undefined);
    stubSweeps(loop);
    vi.spyOn(loop, 'claimAvailableWork').mockResolvedValue(undefined);

    await service.onModuleInit();
    await settle();
    await service.onModuleDestroy();

    expect(pg.unlisten).toHaveBeenCalledTimes(1);
  });

  it('claims nothing for a notification that arrives after shutdown began', async () => {
    const pg = listeningDb();
    const { service, loop } = loopWith(pg.db);
    const claim = vi.spyOn(loop, 'claimAvailableWork').mockResolvedValue(undefined);
    await loop.listenForJobReady();
    await settle();
    claim.mockClear();

    service.stopClaiming();
    pg.notify('job-1');
    await settle();

    expect(claim).not.toHaveBeenCalled();
  });
});

describe('tick-counted schedules', () => {
  it('count poll ticks only: notifications and finished dispatches in between run no sweep', async () => {
    vi.stubEnv('EVE_ORCH_PIPELINE_RECONCILE_INTERVAL_TICKS', '3');
    vi.stubEnv('EVE_ORCH_WAKE_ON_INTERVAL_TICKS', '3');
    const pg = listeningDb();
    const { loop } = loopWith(pg.db);
    const sweeps = stubSweeps(loop);
    const claim = vi.spyOn(loop, 'claimAvailableWork').mockResolvedValue(undefined);
    vi.spyOn(loop, 'processJob').mockResolvedValue(undefined);
    await loop.listenForJobReady();
    await settle();
    claim.mockClear();

    for (let poll = 1; poll <= 3; poll++) {
      loop.requestTick();
      await settle();
      for (let wake = 1; wake <= 4; wake++) {
        pg.notify(`job-${poll}-${wake}`);
        await settle();
      }
      loop.limiter.tryAcquire();
      await loop.dispatchJob({ job: { id: `done-${poll}` }, attempt: { id: `attempt-${poll}` } });
      await settle();
    }

    expect(loop.tickCount).toBe(3);
    // Once per tick (EVE_ORCH_RECOVERY_INTERVAL_TICKS and
    // EVE_ORCH_STALE_RECOVERY_INTERVAL_TICKS default to 1).
    for (const sweep of [
      sweeps.completed,
      sweeps.initTimeouts,
      sweeps.startupTimeouts,
      sweeps.staleRunning,
      sweeps.terminated,
      sweeps.zombieRoots,
    ]) {
      expect(sweep).toHaveBeenCalledTimes(3);
    }
    // Once every 3 ticks.
    expect(sweeps.pipelineReconcile).toHaveBeenCalledTimes(1);
    expect(sweeps.wakeOn).toHaveBeenCalledTimes(1);
    // Every tick, notification and finished dispatch claimed.
    expect(claim).toHaveBeenCalledTimes(3 + 3 * 4 + 3);
  });

  it('a finished dispatch frees its slot and asks for a claim pass, not a tick', async () => {
    const { loop } = loopWith({});
    const claim = vi.spyOn(loop, 'claimAvailableWork').mockResolvedValue(undefined);
    const tick = vi.spyOn(loop, 'tick');
    vi.spyOn(loop, 'processJob').mockResolvedValue(undefined);

    loop.limiter.tryAcquire();
    await loop.dispatchJob({ job: { id: 'job-1' }, attempt: { id: 'attempt-1' } });
    await settle();

    expect(loop.limiter.inFlight).toBe(0);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(tick).not.toHaveBeenCalled();
  });
});

describe('claiming a burst of ready jobs', () => {
  /** Ready jobs the claim query hands out one at a time, then none. */
  function readyJobs(loop: Internals, count: number) {
    const queue = Array.from({ length: count }, (_, i) => ({ job: { id: `job-${i + 1}` }, attempt: { id: `attempt-${i + 1}` } }));
    vi.spyOn(loop, 'claimNextPipelineRun').mockResolvedValue(null);
    vi.spyOn(loop, 'claimNextJobWithBudgetCheck').mockImplementation(async () => queue.shift() ?? null);
    vi.spyOn(loop, 'claimNextAssignedJobWithBudgetCheck').mockResolvedValue(null);
    // Dispatches stay in flight, holding their slots.
    return vi.spyOn(loop, 'dispatchJob').mockImplementation(() => new Promise<void>(() => undefined));
  }

  it('claims four jobs that become ready together in one pass with the default four slots', async () => {
    const { loop } = loopWith({});
    const dispatch = readyJobs(loop, 4);

    await loop.claimAvailableWork();

    expect(loop.limiter.limit).toBe(4);
    expect(dispatch).toHaveBeenCalledTimes(4);
    expect(loop.limiter.inFlight).toBe(4);
  });

  it('claims every ready job in one pass when there are more free slots than jobs', async () => {
    vi.stubEnv('ORCH_CONCURRENCY', '6');
    const { loop } = loopWith({});
    const dispatch = readyJobs(loop, 4);

    await loop.claimAvailableWork();

    expect(dispatch.mock.calls.map(([claimed]) => (claimed as { job: { id: string } }).job.id))
      .toEqual(['job-1', 'job-2', 'job-3', 'job-4']);
    expect(loop.limiter.inFlight).toBe(4);
  });
});
