# Orchestrator

> Status: Current
> Last Updated: 2026-11-30
> Purpose: Document claiming, concurrency control, admin APIs, and tuning behavior for the orchestrator.

## Responsibilities

- Claims ready jobs and dispatches them to workers.
- Enforces job gates and dependency order.
- Routes pipeline triggers into job graphs.
- Applies concurrency limits per orchestrator replica.

## Claiming: Notifications and the Poll (Current)

The orchestrator claims work in passes, which never overlap. Two things start
a pass:

- **A job-ready notification.** A trigger on `jobs` (migration
  `00125_job_ready_notify`) sends `NOTIFY eve_job_ready`, with a job id as the
  payload, when a job may have become claimable: a job inserted in `ready`, an
  update that moves a job into `ready` (release, requeue, recovery, staged
  promotion) or clears or brings forward the `defer_until` of a `ready` job,
  and a job reaching `done` or `cancelled` (once for each `ready` job it was
  blocking through `blocks`, `conditional_blocks` or `waits_for`). Postgres
  delivers the notification when the transaction commits. The orchestrator
  `LISTEN`s on the channel and runs a claim pass for each notification, so a
  ready job is claimed within milliseconds of its commit rather than on the
  next poll. A finished dispatch that frees a slot also runs a claim pass.
- **The poll.** Every `ORCH_LOOP_INTERVAL_MS` the orchestrator runs a tick: the
  sweeps that are due (see the tick-counted settings below), then a claim
  pass. The poll is the fallback for what sends no notification: a job whose
  `defer_until` arrives, a deleted relation row, the retry attempt of a
  rejected review, a raised budget cap, and anything sent while the listening
  connection was down.

A claim pass claims one job per free slot until the slots run out or nothing
is left, so jobs that become ready together (for example the first steps of a
workflow) are all claimed in one pass, up to the free slots. Notifications that
arrive during a pass are served by one more pass after it, however many
arrive. A notification only says a job may be claimable: the ready-job queries
still decide (a deferred job, or one with an open blocker, is skipped).

Only ticks count toward the tick-counted settings (`*_INTERVAL_TICKS`, the
heartbeat, pipeline reconcile and `wake_on` checks): claim passes run no sweep,
so a setting of N ticks means every N poll intervals however many
notifications arrive.

If `LISTEN` fails at startup the orchestrator logs a warning and claims on the
poll alone. The client keeps the `LISTEN` on a connection of its own and
listens again after that connection drops; each time it starts listening it
runs a claim pass, for anything sent while it was not. The heartbeat metric
line reports `job_ready_notifications`, the notifications received since
startup. The channel needs a direct session to Postgres: a pooler in
transaction mode does not keep a `LISTEN`.

## Concurrency Control (Current)

Each orchestrator replica runs a concurrency limiter. This controls how many jobs
are dispatched in parallel by that replica.

Key settings:
- `ORCH_LOOP_INTERVAL_MS` (default: `2000`): the poll interval, and the length
  of one tick for the `*_INTERVAL_TICKS` settings.
- `ORCH_CONCURRENCY` (default: `4`)
- `ORCH_CONCURRENCY_MIN` / `ORCH_CONCURRENCY_MAX` (tuner bounds)

Behavior:
- Claims are decoupled from dispatch; each dispatch reserves a slot.
- Slots are released when dispatch finishes or is force-recovered.
- Passes are serialized (no overlapping claim loops) to avoid double-claim races.
- Dispatch completion requests an immediate claim pass when capacity is free.
- Cancelled jobs are treated as terminal and unblock dependents.
- Gate-blocked jobs are requeued with defer backoff to avoid rapid
  claim/fail loops while an environment or branch lock is occupied.

## Auto-Tuner (Current)

Optional resource-aware tuning adjusts concurrency within min/max bounds.

Key settings:
- `ORCH_TUNER_ENABLED`
- `ORCH_TUNER_INTERVAL_MS`
- `ORCH_TUNER_CPU_THRESHOLD`
- `ORCH_TUNER_MEMORY_THRESHOLD`

When enabled, the tuner reads cgroup metrics and nudges concurrency up/down based
on CPU/memory pressure.

## Attempt Recovery (Current)

The orchestrator runs recovery loops to prevent stuck `active` jobs with
`running` attempts.

Recovery paths:
- `recoverCompletedAttempts`: finalizes attempts that already emitted a
  completion event but were never closed.
- `recoverAttemptInitTimeouts`: fails running attempts that were claimed but
  never reached runtime acceptance (`execution_started_at IS NULL`) within the
  init window.
- `recoverAttemptStartupTimeouts`: fails accepted attempts that never emitted
  `lifecycle_harness_start` within the startup window.
- `recoverStaleRunningAttempts`: watchdog that fails attempts that exceed
  timeout/grace or remain idle past stale thresholds. The timeout is the one
  that the step's manifest gives it (`script.timeout`, and `action.timeout` of a
  `run` or a `job`), or `hints.timeout_seconds`, or 1800 seconds. A job service's output is logged
  when it ends, so the worker logs every five minutes that it still runs: one
  that logs nothing has lost its worker.
- `recoverOrphanedJobs` (startup): resets orphaned active jobs from previous
  orchestrator instances and releases gate locks.

Key settings:
- `EVE_ORCH_RECOVERY_INTERVAL_TICKS` (default `1`): interval, in poll ticks, for completed-attempt recovery.
- `EVE_ORCH_STALE_RECOVERY_INTERVAL_TICKS` (default `1`): interval, in poll ticks, for the stale-attempt
  watchdog, the zombie workflow-root sweep and the terminated-attempt sweep.
- `EVE_ORCH_PIPELINE_RECONCILE_INTERVAL_TICKS` (default: 30 s worth of ticks) and
  `EVE_ORCH_WAKE_ON_INTERVAL_TICKS` (default: 15 s worth of ticks): orphaned pipeline-run
  reconcile and `wake_on` checks.
- `EVE_ORCH_ATTEMPT_INIT_TIMEOUT_SECONDS` (default `300`): claim-to-runtime-acceptance bound.
- `EVE_ORCH_ATTEMPT_STARTUP_TIMEOUT_SECONDS` (default `600`): runtime-acceptance-to-harness-start bound.
- `EVE_ORCH_STALE_RUNNING_SECONDS` (default `900`): minimum runtime before idle-stale recovery.
- `EVE_ORCH_STALE_IDLE_SECONDS` (default `900`): required no-progress window for idle-stale recovery. Keep it
  above 300, or a job service that is still running looks idle.
- `EVE_ORCH_TIMEOUT_GRACE_SECONDS` (default `30`): extra grace after the attempt's timeout.
- `EVE_ORCH_ATTEMPT_STALE_MINUTES` (default `5`): startup orphan recovery cutoff.

Watchdog failures complete the running attempt, mark the job failed, emit
`system.job.failed`, release gates/dispatch slots, and try to close a workflow
root parent. The durable code is stored in `attempt.result_json.error_code` and
rendered by `eve job diagnose`:

- `attempt_init_timeout`
- `attempt_startup_timeout`
- `attempt_timeout`
- `attempt_stale`

## Admin API (Internal)

Endpoints:

```
GET  /system/orchestrator/status
POST /system/orchestrator/concurrency
```

Authentication:
- Requires the core service key (`x-eve-service-key: core.<EVE_INTERNAL_CORE_KEY>`),
  or the legacy `EVE_INTERNAL_API_KEY` (`x-internal-api-key` or Bearer) while it is set.

Example:

```bash
curl -H "x-eve-internal-token: $EVE_INTERNAL_API_KEY" \
  $EVE_API_URL/system/orchestrator/status

curl -X POST -H "x-eve-internal-token: $EVE_INTERNAL_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"limit":4}' \
  $EVE_API_URL/system/orchestrator/concurrency
```

## CLI (Internal)

```bash
eve system orchestrator status
eve system orchestrator set-concurrency <n>
```

## Related

- [Pipelines](./pipelines.md)
- [Environment Gating](./environment-gating.md)
- [Job API](./job-api.md)
