# Job start latency

> **Status**: current. The bench is `scripts/bench/job-start-latency.mjs`;
> its tests run with `node --test scripts/bench/__tests__/job-start-latency.test.mjs`.

How long an agent job waits before its code can run, how to measure it on
any instance, and how to read the numbers.

## What is measured

**Start latency** is the time from a job becoming ready to its attempt's
`execution_started_at`: the moment the runner accepted the job (the worker
records it when the runner pod takes the submit). It is made of the two
receipt phases before execution:

| Term | From | To |
|---|---|---|
| `start_ms` | `ready_at` (`created_at` when it is null) | `execution_started_at` |
| `queue_wait_ms` | the later of `ready_at` (or `created_at`) and `defer_until` | `claimed_at` |
| `orchestrator_ms` | `claimed_at` | `execution_started_at` |

`claimed_at` is the attempt's `started_at`, when the orchestrator claimed
the job. With no `defer_until`, `start_ms = queue_wait_ms + orchestrator_ms`.
The two phases are the receipt's (`assemble-attempt-receipt.ts`); the bench
computes them itself from `GET /jobs/:id` and `GET /jobs/:id/attempts`,
because a receipt is written only when the attempt ends. Every timestamp is
the database's clock.

- `queue_wait_ms` is the orchestrator's. It claims a job as soon as the
  transaction that made it ready commits (a `pg_notify` on `eve_job_ready`;
  see [orchestrator.md](orchestrator.md)), with the poll
  (`ORCH_LOOP_INTERVAL_MS`, default 2 s) as the fallback, so this is
  milliseconds unless there is no free dispatch slot (`ORCH_CONCURRENCY`,
  default 4). A burst larger than the free slots queues here.
- `orchestrator_ms` is dispatch and the runner: the worker's preparation,
  egress policies, getting a runner pod, and the runner's boot. Where that
  time goes is in the attempt's `runtime_meta.pod_timing` and the receipt's
  `startup` (see [runner-pods.md](runner-pods.md#start-up-where-the-time-goes)).

The clone, secrets, hooks and harness come after `execution_started_at` and
are not part of start latency (see `eve job receipt <id>`).

## Warm, cold and scale-from-zero

| Start | What happened | How a sample shows it |
|---|---|---|
| **warm** | A pre-started runner pod of the job's class was free in its warm pool and was claimed. | `backend: "sandbox"`, `warm: true` |
| **cold** | No free warm pod, but a runner node had room and already held the runner image: a pod was created and booted. | `backend: "pod"`, or `"sandbox"` with `warm: false` (a claim on an empty pool); `pod_timing.ms.pull` 0 and a short `schedule` |
| **scale-from-zero** | No runner node had room: a node was added (and the image pulled) before the pod could start. | `backend: "pod"`; a long `pod_timing.ms.schedule` (and `pull`) |

A `fallback` on a sample means a claim was tried and the worker fell back to
a plain pod, so the sample carries up to `EVE_SANDBOX_CLAIM_TIMEOUT`
(default 10 s) of waiting first. `heavy` jobs, jobs with toolchains or app
CLIs, and every job of a `strict` project never use a warm pool (see
[runner pods](runner-pods.md), the egress self-check). Without `pod_timing`
(older workers), tell cold from scale-from-zero by the node pool's events.

The start time here ends when the runner accepts the job. What a person
waits for runs on to the harness's first output: the self-check (beside the
workspace checkout), workspace hooks, and the harness's own start. The job's
log entries carry those times (`lifecycle_*` entries and the harness `event`
lines, each with the pod's `ts`). Claude-family harnesses run Claude Code
with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`: a job needs only the model
API, and the telemetry, error reporting and update checks cost about a
second of Claude Code's start (median 2.9 s to 1.9 s on a test install).

The class follows [runner pods](runner-pods.md#job-classes-and-templates):
`chat` is a job labelled `chat`; `job` is everything else; `heavy` is a
resource class with Kubernetes sizing (from the job's hints or the
manifest's defaults), toolchains or app CLIs. Run the `job` and `chat`
classes in a project whose manifest sets no default resource class, or every
job there is `heavy`.

## Running the bench

The bench drives the `eve` CLI (`eve job create`, `eve job show --verbose`,
`eve job cancel`, all `--json`), so it uses whatever profile, API URL and
sign-in the CLI has; `--profile` and `--api-url` pick others. It never reads
or prints a token. Each job gets the label `bench` and the run id in its
title (`eve job list --label bench` finds them). By default each job is
cancelled as soon as its execution has started, so no model is called;
`--keep` lets jobs run their one-line prompt to the end. `--dry-run` prints
every command and request without creating anything.

Warm pool sizes are instance settings (admin):

```bash
eve system settings set runner.warm_pool.job 2   # or runner.warm_pool.chat
eve system security reconcile                    # renders the pools
```

From the repository root, with `proj_xxx` a test project:

```bash
B="node scripts/bench/job-start-latency.mjs --project proj_xxx"

# Warm: pool of the class sized 1 or more and filled. --interval must exceed
# the time the pool takes to replace a claimed pod.
$B --class job --count 20 --interval 30 --out warm-job.json

# Cold: pool of the class sized 0, a runner node up with the runner image
# (run one job first and drop it, or the first sample may be scale-from-zero).
$B --class job --count 10 --interval 10 --out cold-job.json

# Burst: K jobs at once. With a pool of P < K, the first P are warm.
$B --class job --mode burst --burst-size 4 --out burst-4.json

# After idle: leave the instance without jobs past the node pool's
# scale-down time, then one job (or a few, an idle period apart).
$B --class job --count 1 --out after-idle.json
$B --class job --count 3 --interval 1200 --out after-idle-3.json

# Heavy (always cold) and toolchain jobs; chat jobs.
$B --class heavy --count 10 --interval 10
$B --class heavy --toolchain python --count 5 --interval 10
$B --class chat --count 20 --interval 30
```

Put the pool sizes back afterwards. `--timeout` (default 360 s, above the
orchestrator's 300 s `EVE_ORCH_ATTEMPT_INIT_TIMEOUT_SECONDS`) bounds the
wait for each job; a job that has not started by then is a failure and is
cancelled. Ctrl-C cancels the jobs still out and prints the summary so far;
a second Ctrl-C exits at once and lists any jobs left to cancel.

`--harness` picks the harness (`claude`, `mclaude`, `zai`, `gemini`, `code`,
`codex`, `pi`; default the project's own). With one named, `--model`
defaults to its cheapest known model (`haiku` for `claude` and `mclaude`,
`gemini-2.5-flash` for `gemini`), else the harness default. That matters
only with `--keep`.

## Reading the output

Each job prints one line on stderr as it starts:

```
[ 3/20] job_xxx  start 4.21s = queue 0.31s + orchestrator 3.90s  backend=sandbox warm
[ 4/20] job_xxx  start 9.80s = queue 0.40s + orchestrator 9.40s  backend=pod (schedule 1.00s, pull 0.00s)
```

stdout (and `--out`) get one JSON summary:

```json
{
  "bench": "job-start-latency", "run_id": "sl-20260101T120000-ab12",
  "api_host": "api.example.com", "platform_version": "0.1.0",
  "project": "proj_xxx", "class": "job", "mode": "sequential", "count": 20,
  "started_at": "...", "finished_at": "...", "interrupted": false,
  "samples": [{ "n": 1, "job_id": "job_xxx", "attempt": 1,
    "created_at": "...", "ready_at": "...", "claimed_at": "...", "execution_started_at": "...",
    "start_ms": 4210, "queue_wait_ms": 310, "orchestrator_ms": 3900,
    "backend": "sandbox", "fallback": null, "warm": true, "pod_timing": { "...": "..." } }],
  "stats": { "start_ms": { "n": 20, "min": 0, "p50": 0, "p95": 0, "max": 0, "mean": 0 },
             "queue_wait_ms": { "...": "..." }, "orchestrator_ms": { "...": "..." } },
  "percentile_method": "nearest-rank ...",
  "notes": [],
  "failures": [{ "n": 7, "job_id": "job_xxx", "reason": "execution did not start within 360s (last seen: phase=active, attempt#1 running, backend=pod)" }]
}
```

- **Percentiles** are nearest-rank: pN is the value at rank
  `ceil(N/100 × n)` of the sorted samples, always an observed value. p50 of
  an even n is the lower middle value. With n under 20, p95 is the max or
  next to it, so the summary adds a note and the max is the number to read.
  The mean is rounded to a whole millisecond.
- **Stats** cover the jobs that started; `failures` lists the rest with
  where each was last seen, including the worker's last word on a pod that
  is not ready (`runtime_meta.pod_wait`, e.g. unscheduled while a node is
  added).
- **Exit code**: 0 all started, 1 some failed, 2 bad options or the CLI is
  not ready (signed out, no project), 130 interrupted.
- Compare runs by `class`, `backend` and `warm` together: a warm p50 next to
  a cold p50 shows what the pool saves, and the burst's spread shows the
  pool and slot limits.

## Related

- [runner pods](runner-pods.md): backends, classes and warm pools
- [orchestrator](orchestrator.md): concurrency and attempt timeouts
- [job CLI](job-cli.md): `eve job diagnose` and `eve job receipt`
