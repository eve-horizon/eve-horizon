/**
 * Running a prepared job in a runner pod.
 *
 * The worker has already done every database and internal-API call the job
 * needs (the submit body). Here it starts a pod, POSTs the submit with the
 * pod's inbound key, and waits. The attempt is recorded only once the
 * runner's pushed result exists AND the pod has ended: a pod that ends with
 * no result fails the attempt, and a pod that outlives its result is removed
 * before the result is returned. The pod is removed whatever happens.
 */

import { setTimeout as delay } from 'node:timers/promises';
import {
  DEFAULT_EVE_API_APP_URL,
  DEFAULT_PLATFORM_NAMESPACE,
  DEFAULT_RUNNER_NAMESPACE,
  createRunnerInboundKey,
  getCorrelationHeaders,
  runnerPoolKey,
  runnerClassLabels,
  runnerClassResources,
  runnerJobLabels,
  runnerRuntimeFor,
  runnerStartupTiming,
  runnerWorkspace,
  type PodWait,
  type RunnerClass,
  type RunnerStartupMarks,
  type RunnerStartupTiming,
  RUNNER_INBOUND_KEY_HEADER,
  RUNNER_PORT,
  RUNNER_SUBMIT_PATH,
  type HarnessResult,
  type RunnerResultReport,
  type RunnerSubmit,
} from '@eve/shared';
import { createPlainPodBackend, type PodCreatedMeta, type RunnerPodPlan, type RunnerPodStartup } from './k8s-runner.js';
import { ensureSpare, spareBuild, takeSpare, type SpareSettings, type TakenSpare } from './runner-spares.js';
import { parseDurationMs, runnerKube } from './runner-kube.js';
import {
  SandboxClaimUnavailable,
  createSandboxClaimBackend,
  runnerNamespaceExists,
  sandboxCrdsPresent,
  sandboxPoolSize,
} from './sandbox-claim-backend.js';
import { ensureRunnerEgress, runnerEgressIsStrict } from '../network/runner-egress.js';

/** Where a runner pod comes from: a plain pod, or a SandboxClaim. */
export interface RunnerPodBackend {
  /**
   * Create the pod and wait until it is Ready with an IP. `submitKey` is the
   * key the pod takes a submit with, when it is not the dispatch's own
   * per-pod key (a claimed pod takes the worker's pool key). `startup` says
   * how it went, for the attempt's start-up timing.
   */
  start(signal?: AbortSignal): Promise<{ ip: string; podName: string; namespace: string; submitKey?: string; startup?: RunnerPodStartup }>;
  /** Whether the pod has terminated (or is gone). */
  podEnded(): Promise<boolean>;
  /** Remove the pod (and anything created with it). Idempotent. */
  stop(cancelled: boolean): Promise<void>;
  /**
   * A spare's submit failed: give the spare up and start a fresh pod in its
   * place (once). Backends without a cheaper fallback leave this out.
   */
  fallBack?(reason: string, signal?: AbortSignal): ReturnType<RunnerPodBackend['start']>;
  /**
   * Called once the job is over and its pod removed, in the background: keeps
   * a spare for the project's next job. Not earlier: a pod starting beside a
   * job that is starting slows that job down.
   */
  afterJob?(): void;
}

export interface RunnerDispatchDeps {
  backend: RunnerPodBackend;
  /** POST the submit; sets `marks.health` when the runner's /health first answers. */
  submit(ip: string, body: RunnerSubmit, inboundKey: string, signal?: AbortSignal, marks?: RunnerStartupMarks): Promise<void>;
  readResult(attemptId: string): Promise<RunnerResultReport | null>;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  now?(): number;
}

export interface RunnerDispatchOptions {
  inboundKey: string;
  pollMs?: number;
  /** How long to wait for a result before giving up (default EVE_K8S_POLL_TIMEOUT_MS or 30 min). */
  timeoutMs?: number;
  /** How long a pod may run on after its result before it is removed. */
  resultGraceMs?: number;
  signal?: AbortSignal;
  /** Called once the runner has accepted the submit. */
  onSubmitted?: () => Promise<void>;
  /**
   * Called after onSubmitted, off the start path, with where the start-up
   * time went (the marks plus what the backend learned).
   */
  onStartup?: (marks: RunnerStartupMarks, startup: RunnerPodStartup | undefined) => Promise<void>;
  /** When dispatch began (epoch ms); default when runInRunnerPod is called. */
  dispatchAt?: number;
  /** When the worker received the job, before preparing it (epoch ms). */
  receivedAt?: number;
}

export type RunnerOutcome = HarnessResult & { gitMeta?: RunnerResultReport['git']; resultReport?: RunnerResultReport };

function failure(attemptId: string, error: string): RunnerOutcome {
  return { attemptId: attemptId as HarnessResult['attemptId'], success: false, exitCode: 1, error };
}

/** A runner's report as the HarnessResult the worker records. */
export function harnessResultFromReport(attemptId: string, report: RunnerResultReport): RunnerOutcome {
  return {
    attemptId: attemptId as HarnessResult['attemptId'],
    success: report.success,
    exitCode: report.exit_code,
    ...(report.error ? { error: report.error } : {}),
    ...(report.result_text !== undefined ? { resultText: report.result_text } : {}),
    ...(report.result_json !== undefined ? { resultJson: report.result_json as HarnessResult['resultJson'] } : {}),
    ...(report.duration_ms !== undefined ? { durationMs: report.duration_ms } : {}),
    ...(report.token_input !== undefined ? { tokenInput: report.token_input } : {}),
    ...(report.token_output !== undefined ? { tokenOutput: report.token_output } : {}),
    ...(report.git ? { gitMeta: report.git } : {}),
    resultReport: report,
  };
}

export async function runInRunnerPod(submit: RunnerSubmit, deps: RunnerDispatchDeps, opts: RunnerDispatchOptions): Promise<RunnerOutcome> {
  const signal = opts.signal;
  signal?.throwIfAborted();
  const now = deps.now ?? Date.now;
  const pollMs = opts.pollMs ?? 2000;
  const timeoutMs = opts.timeoutMs ?? 30 * 60 * 1000;
  const graceMs = opts.resultGraceMs ?? 30_000;
  try {
    const marks: RunnerStartupMarks = { dispatch: opts.dispatchAt ?? Date.now(), ...(opts.receivedAt ? { received: opts.receivedAt } : {}) };
    let pod = await deps.backend.start(signal);
    marks.createRequested = pod.startup?.createRequested;
    marks.created = pod.startup?.created;
    marks.readySeen = pod.startup?.readySeen ?? Date.now();
    try {
      await deps.submit(pod.ip, submit, pod.submitKey ?? opts.inboundKey, signal, marks);
    } catch (err) {
      // A spare that would not take the job (it ended, or refused the key): once, a fresh pod.
      if (!deps.backend.fallBack || signal?.aborted) throw err;
      pod = await deps.backend.fallBack(err instanceof Error ? err.message : String(err), signal);
      marks.readySeen = pod.startup?.readySeen ?? Date.now();
      await deps.submit(pod.ip, submit, pod.submitKey ?? opts.inboundKey, signal, marks);
    }
    marks.submitted = Date.now();
    await opts.onSubmitted?.();
    await opts.onStartup?.(marks, pod.startup).catch((err) => {
      console.warn(`[runner] could not record the start-up of ${submit.attempt_id}: ${err instanceof Error ? err.message : String(err)}`);
    });

    const deadline = now() + timeoutMs;
    let result: RunnerResultReport | null = null;
    let resultAt = 0;
    let removed = false;
    for (;;) {
      signal?.throwIfAborted();
      if (!result) {
        result = await deps.readResult(submit.attempt_id);
        if (result) resultAt = now();
      }
      signal?.throwIfAborted();
      if (await deps.backend.podEnded()) break;
      if (result && !removed && now() - resultAt > graceMs) {
        await deps.backend.stop(false);
        removed = true;
      }
      if (!result && now() > deadline) return failure(submit.attempt_id, `Runner timed out after ${timeoutMs}ms`);
      await deps.sleep(pollMs, signal);
    }
    // The runner may push its result just before it exits.
    result ??= await deps.readResult(submit.attempt_id);
    if (!result) return failure(submit.attempt_id, 'Runner pod ended without a result');
    return harnessResultFromReport(submit.attempt_id, result);
  } catch (err) {
    if (signal?.aborted) throw signal.reason ?? err;
    return failure(submit.attempt_id, err instanceof Error ? err.message : String(err));
  } finally {
    await deps.backend.stop(Boolean(signal?.aborted));
  }
}

/** A millisecond setting: a whole number of ms, or a duration (`5s`); `fallback` when unset or invalid. */
export function positiveMs(value: string | undefined, fallback: number): number {
  const text = value?.trim();
  if (!text) return fallback;
  if (/^\d+$/.test(text)) return Number(text) > 0 ? Number(text) : fallback;
  try {
    const ms = parseDurationMs(text, 'duration');
    return ms > 0 ? ms : fallback;
  } catch {
    return fallback;
  }
}

/** Whether the runner at `ip` answers /health within `budgetMs` (tries 250 ms apart, each with up to a 2 s deadline). */
export async function runnerAnswers(ip: string, budgetMs: number, signal?: AbortSignal): Promise<boolean> {
  const until = Date.now() + budgetMs;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const deadline = AbortSignal.timeout(Math.max(1, Math.min(2000, until - Date.now())));
      if ((await fetch(`http://${ip}:${RUNNER_PORT}/health`, { method: 'GET', signal: signal ? AbortSignal.any([signal, deadline]) : deadline })).ok) return true;
    } catch {
      signal?.throwIfAborted();
    }
    if (Date.now() + 250 >= until) return false;
    await delay(250, undefined, { signal });
  }
}

/**
 * POST the submit to the runner, once its /health answers. The pod is
 * already Ready (its readiness probe is /health), so the first try normally
 * answers; each try has its own deadline (EVE_K8S_RUNNER_HEALTH_TIMEOUT_MS,
 * default 2000), so a dropped packet costs seconds, not minutes.
 */
export async function submitToRunner(ip: string, body: RunnerSubmit, inboundKey: string, signal?: AbortSignal, marks?: RunnerStartupMarks): Promise<void> {
  const attempts = parseInt(process.env.EVE_K8S_RUNNER_RETRIES ?? '20', 10);
  const retryMs = parseInt(process.env.EVE_K8S_RUNNER_RETRY_DELAY_MS ?? '250', 10);
  const tryMs = parseInt(process.env.EVE_K8S_RUNNER_HEALTH_TIMEOUT_MS ?? '2000', 10);
  let healthy = false;
  for (let attempt = 1; attempt <= attempts && !healthy; attempt += 1) {
    try {
      const deadline = AbortSignal.timeout(tryMs);
      healthy = (await fetch(`http://${ip}:${RUNNER_PORT}/health`, { method: 'GET', signal: signal ? AbortSignal.any([signal, deadline]) : deadline })).ok;
    } catch {
      signal?.throwIfAborted();
    }
    if (!healthy) await delay(retryMs, undefined, { signal });
  }
  if (!healthy) throw new Error(`Runner not ready after ${attempts} attempts`);
  if (marks) marks.health = Date.now();

  const response = await fetch(`http://${ip}:${RUNNER_PORT}${RUNNER_SUBMIT_PATH}`, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json', [RUNNER_INBOUND_KEY_HEADER]: inboundKey, ...getCorrelationHeaders() },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`Runner submit failed: ${response.status} ${await response.text().catch(() => '')}`);
  }
}

export interface DispatchToRunnerPodOptions {
  pod: RunnerPodPlan & {
    /** The job's class (template and pool): chat, job or heavy. */
    jobClass?: RunnerClass;
    /** The job's timeout, for the claim's shutdown time. */
    timeoutSeconds?: number;
    /** Instance setting runner.runtime_class. */
    runtimeClass?: string | null;
  };
  /** Spare runner pods for this job's class (instance settings runner.spares.*); off when absent or count 0. */
  spares?: SpareSettings;
  /** The runner's pushed result, read from the database. */
  readResult(attemptId: string): Promise<RunnerResultReport | null>;
  onPodCreated?: (meta: PodCreatedMeta) => Promise<void>;
  onSubmitted?: () => Promise<void>;
  /** Each new reason a runner pod is not ready yet (plain pods; recorded so a stuck start says why). */
  onWaiting?: (wait: PodWait) => Promise<void>;
  /** Where the start-up time went, recorded after the runner accepted the job. */
  onStartupTiming?: (timing: RunnerStartupTiming) => Promise<void>;
  /** When the worker received the job (epoch ms), before preparing it. */
  receivedAt?: number;
  signal?: AbortSignal;
}

/**
 * The pod for a job. A job that mounts the org filesystem runs as a plain pod
 * in the platform namespace, where the org filesystem claim lives (only under
 * legacy and audit: strict mounts none). Every other job runs in the runner
 * namespace: through a SandboxClaim on its class's warm pool when the
 * agent-sandbox CRDs are present and that pool holds warm pods, else as the
 * identical pod created directly (a pool sized 0 would only make the claim
 * wait for a cold pod). A job with init containers (toolchains, app CLIs) or
 * a resource class it names (sized pod) always gets a plain pod: a claim
 * cannot vary the pod. So does a job under the strict profile (self-check
 * `enforce`): its project's runner policies select pods by project label,
 * and a warm pod gets that label only when claimed, which the network layer
 * can take tens of seconds to apply to a running pod. Until then the pod
 * cannot reach the API. A pod created with its labels has them from its
 * first packet. Every class works in an emptyDir unless heavy's workspace is
 * set to a claim (`runnerWorkspace`).
 */
async function runnerBackendFor(
  submit: RunnerSubmit,
  opts: DispatchToRunnerPodOptions,
  inboundKeySha256: string,
): Promise<RunnerPodBackend> {
  const plan = opts.pod;
  const jobClass = plan.jobClass ?? 'job';
  const runtime = runnerRuntimeFor(plan.runtimeClass);
  const labels = { ...runnerClassLabels(jobClass), ...runnerJobLabels({ projectId: submit.project_id, attemptId: submit.attempt_id, jobClass }) };
  if (plan.orgFs) {
    return createPlainPodBackend({ submit, plan: { ...plan, labels, runtime, workspace: 'pvc' }, inboundKeySha256, onPodCreated: opts.onPodCreated, onWaiting: opts.onWaiting });
  }

  const namespace = process.env.EVE_RUNNER_NAMESPACE || DEFAULT_RUNNER_NAMESPACE;
  const workspace = runnerWorkspace(jobClass);
  const plain = (fallback?: string) => createPlainPodBackend({
    submit,
    plan: {
      ...plan,
      labels,
      runtime,
      workspace: workspace.kind,
      workspaceSize: workspace.kind === 'pvc' ? workspace.size : workspace.sizeLimit,
      resources: plan.resources ?? runnerClassResources(jobClass),
    },
    namespace,
    inboundKeySha256,
    onPodCreated: opts.onPodCreated,
    onWaiting: opts.onWaiting,
    fallback,
  });
  const varies = (plan.toolchains?.length ?? 0) > 0 || (plan.appClis?.length ?? 0) > 0 || Boolean(plan.resources);
  const strict = submit.self_check === 'enforce';
  // A warm pod takes a submit only with the worker's pool key; without one, claim nothing.
  const poolKey = runnerPoolKey();
  // A spare of the job's project and class, when the instance keeps them:
  // created with the project's labels, so strict jobs may take one too.
  const spares = opts.spares;
  let afterJob: (() => void) | undefined;
  const keepingSpares = <B extends RunnerPodBackend>(backend: B): B => (afterJob ? Object.assign(backend, { afterJob }) : backend);
  if (spares && spares.count > 0 && jobClass !== 'heavy' && !varies && poolKey) {
    const build = spareBuild(poolKey.sha256, runtime);
    let takeFailed = false;
    const taken = await takeSpare({
      namespace, projectId: submit.project_id, jobClass, jobId: submit.job_id, attemptId: submit.attempt_id,
      poolKey: poolKey.key, build, idleSeconds: spares.idleSeconds, signal: opts.signal,
    }).catch((err) => {
      // A take that cannot work (no patch right, say) must not leave spares nobody takes.
      takeFailed = true;
      console.warn(`[runner] could not take a spare for ${submit.project_id}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    if (!takeFailed) {
      // The project is active: keep a spare ready for its next job once this
      // one is over. A spare booting while this job starts would compete with
      // it for the node's CPU and slow the start a spare is there to speed up.
      afterJob = () => {
        void ensureSpare({ namespace, projectId: submit.project_id, jobClass, settings: spares, poolKey: poolKey.key, build, runtime })
          .catch((err) => console.warn(`[runner] could not start a spare for ${submit.project_id}: ${err instanceof Error ? err.message : String(err)}`));
      };
    }
    if (taken) return keepingSpares(spareBackend(taken, namespace, (reason) => plain(reason), opts.onPodCreated));
  }
  if (varies || strict || !poolKey || !(await sandboxCrdsPresent()) || !(await sandboxPoolSize(namespace, jobClass))) return keepingSpares(plain());
  // Strict runner egress (with the runner mode not strict) also needs the label from the start.
  if (await runnerEgressIsStrict(submit.project_id)) return keepingSpares(plain());

  const claim = createSandboxClaimBackend({
    namespace,
    jobClass,
    submit,
    timeoutSeconds: plan.timeoutSeconds ?? Math.ceil(parseInt(process.env.EVE_K8S_POLL_TIMEOUT_MS ?? '1800000', 10) / 1000),
    poolKeySha256: poolKey.sha256,
    onPodCreated: opts.onPodCreated as never,
    onWaiting: opts.onWaiting,
  });
  let active: RunnerPodBackend = claim;
  return keepingSpares({
    async start(signal) {
      const claimStarted = Date.now();
      try {
        const pod = await claim.start(signal);
        // A warm pod whose node is going away (a spot VM reclaimed, say) is
        // Ready to the API but drops traffic: one that does not answer soon
        // is given up for a fresh pod, as for any other unusable claim.
        const budgetMs = positiveMs(process.env.EVE_SANDBOX_CLAIM_HEALTH_TIMEOUT_MS, 5000);
        if (!(await runnerAnswers(pod.ip, budgetMs, signal))) {
          throw new SandboxClaimUnavailable(`claimed pod ${pod.podName} at ${pod.ip} did not answer /health within ${budgetMs}ms`);
        }
        return { ...pod, submitKey: poolKey.key };
      } catch (err) {
        if (signal?.aborted || !(err instanceof SandboxClaimUnavailable)) throw err;
        // A controller outage costs latency, never the job: drop the claim, create the pod directly.
        console.warn(`[runner] ${err.message}; creating the runner pod directly`);
        await claim.stop(false);
        const abandonedMs = Date.now() - claimStarted;
        active = plain(err.message);
        const started = await active.start(signal);
        return started.startup ? { ...started, startup: { ...started.startup, fallbackMs: abandonedMs } } : started;
      }
    },
    podEnded: () => active.podEnded(),
    stop: (cancelled) => active.stop(cancelled),
  } satisfies RunnerPodBackend);
}

/**
 * A taken spare (runner-spares.ts) as a backend. It is Ready already; one
 * that does not answer /health within a short budget is deleted and the job
 * gets a fresh pod. Otherwise it ends and is removed like a plain pod.
 */
function spareBackend(
  taken: TakenSpare,
  namespace: string,
  fallback: (reason: string) => RunnerPodBackend,
  onPodCreated?: (meta: PodCreatedMeta) => Promise<void>,
): RunnerPodBackend {
  let active: RunnerPodBackend | null = null;
  let takenAt = Date.now();
  // Give the spare up for a fresh pod: delete it first, so a submit it may
  // have taken after all cannot run beside the fresh pod's.
  const giveUp = async (reason: string, signal?: AbortSignal) => {
    await runnerKube().deletePod(namespace, taken.podName, 0).catch(() => undefined);
    console.warn(`[runner] ${reason}; creating the runner pod directly`);
    active = fallback(reason);
    const started = await active.start(signal);
    return started.startup ? { ...started, startup: { ...started.startup, fallbackMs: Date.now() - takenAt } } : started;
  };
  return {
    async start(signal) {
      takenAt = Date.now();
      const budgetMs = positiveMs(process.env.EVE_SPARE_HEALTH_TIMEOUT_MS, 2000);
      if (!(await runnerAnswers(taken.ip, budgetMs, signal))) {
        return giveUp(`spare ${taken.podName} did not answer /health within ${budgetMs}ms`, signal);
      }
      await onPodCreated?.({ runtime: 'k8s', backend: 'spare', pod_name: taken.podName, namespace });
      return {
        ip: taken.ip, podName: taken.podName, namespace, submitKey: taken.key,
        startup: { backend: 'spare', pod: taken.pod, createRequested: takenAt, readySeen: Date.now() },
      };
    },
    async fallBack(reason, signal) {
      if (active) throw new Error(reason);
      return giveUp(`spare ${taken.podName} did not take the job (${reason})`, signal);
    },
    async podEnded() {
      if (active) return active.podEnded();
      try {
        const pod = await runnerKube().readPod(namespace, taken.podName);
        return !pod || pod.status?.phase === 'Succeeded' || pod.status?.phase === 'Failed';
      } catch (err) {
        console.warn(`[runner] could not read pod ${taken.podName}, polling on: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    },
    async stop(cancelled) {
      if (active) return active.stop(cancelled);
      await runnerKube().deletePod(namespace, taken.podName, cancelled ? 5 : undefined)
        .catch((err) => console.error(`Failed to delete pod ${taken.podName}: ${err instanceof Error ? err.message : err}`));
    },
  };
}

/** The workspace a job's pod has: a claim for org filesystem pods and heavy with EVE_K8S_RUNNER_WORKSPACE=pvc, else an emptyDir. */
function workspaceKind(plan: DispatchToRunnerPodOptions['pod']): 'emptyDir' | 'pvc' {
  return plan.orgFs ? 'pvc' : runnerWorkspace(plan.jobClass ?? 'job').kind;
}

/** Run a prepared job in a fresh runner pod and return its recorded outcome. */
export async function dispatchToRunnerPod(submit: RunnerSubmit, opts: DispatchToRunnerPodOptions): Promise<RunnerOutcome> {
  opts.signal?.throwIfAborted();
  const dispatchAt = Date.now();
  // egress.default_deny: the project's runner policies (or, under audit and
  // legacy, its allow-all companion) exist before a claim labels a pod with
  // the project or a plain pod starts with it; eve-runner-deny holds until then.
  // egress.allow_hosts at strict with no FQDN provider refuses the job here.
  const refused = await ensureRunnerEgress(submit.project_id);
  if (refused) return failure(submit.attempt_id, refused);
  if (!opts.pod.orgFs) {
    const namespace = process.env.EVE_RUNNER_NAMESPACE || DEFAULT_RUNNER_NAMESPACE;
    if (!(await runnerNamespaceExists(namespace))) {
      return failure(submit.attempt_id, `The runner namespace ${namespace} does not exist, so no runner pod can start. `
        + 'Apply the runner pieces of k8s/base (runner-namespace.yaml, runner-serviceaccount.yaml, runner-rbac.yaml and '
        + 'runner-network-policies.yaml) to the cluster, or set EVE_RUNNER_NAMESPACE on the worker to the namespace that holds them.');
    }
  }
  const inbound = createRunnerInboundKey();
  const backend = await runnerBackendFor(submit, opts, inbound.sha256);
  const jobClass = opts.pod.jobClass ?? 'job';
  try {
    return await runInRunnerPod(submit, {
      backend,
      submit: submitToRunner,
      readResult: opts.readResult,
      sleep: (ms, signal) => delay(ms, undefined, { signal }),
    }, {
      inboundKey: inbound.key,
      pollMs: parseInt(process.env.EVE_K8S_RUNNER_POLL_MS ?? '2000', 10),
      timeoutMs: parseInt(process.env.EVE_K8S_POLL_TIMEOUT_MS ?? '1800000', 10),
      resultGraceMs: parseInt(process.env.EVE_K8S_RUNNER_RESULT_GRACE_MS ?? '30000', 10),
      signal: opts.signal,
      dispatchAt,
      receivedAt: opts.receivedAt,
      onSubmitted: opts.onSubmitted,
      onStartup: opts.onStartupTiming && (async (marks, startup) => {
        // A warm pod's own start-up (before the claim) is not this job's; a pod started for it has events worth reading.
        const meta = startup?.pod?.metadata;
        const createdAt = meta?.creationTimestamp ? new Date(meta.creationTimestamp).getTime() : NaN;
        const startedForJob = startup?.backend === 'pod' || (Number.isFinite(createdAt) && createdAt >= (marks.createRequested ?? 0) - 1000);
        const events = meta?.name && meta.namespace && startedForJob ? await runnerKube().podEvents(meta.namespace, meta.name) : null;
        await opts.onStartupTiming!(runnerStartupTiming({
          backend: startup?.backend ?? 'pod',
          runnerClass: jobClass,
          workspace: workspaceKind(opts.pod),
          marks,
          pod: startup?.pod ?? null,
          events,
          fallback: startup?.fallback,
          fallbackMs: startup?.fallbackMs,
        }));
      }),
    });
  } finally {
    // Off the job's path: its pod is gone and its outcome is in hand.
    backend.afterJob?.();
  }
}

/**
 * The API URL a runner reports to: EVE_API_APP_URL, the URL apps get (the
 * API's public port by its cluster name; the same default as the deployer's),
 * never the worker's own EVE_API_URL, which may be a short name the runner
 * namespace cannot resolve or the internal port its egress policy blocks. A
 * single-label host is qualified with the platform namespace, as the
 * deployer does for apps.
 */
export function runnerApiUrl(): string {
  const raw = process.env.EVE_API_APP_URL || DEFAULT_EVE_API_APP_URL;
  try {
    const url = new URL(raw);
    if (url.hostname.includes('.') || url.hostname === 'localhost' || /^[0-9.]+$|:/.test(url.hostname)) return raw;
    url.hostname = `${url.hostname}.${process.env.EVE_K8S_NAMESPACE || DEFAULT_PLATFORM_NAMESPACE}.svc.cluster.local`;
    return url.toString().replace(/\/$/, '');
  } catch {
    return raw;
  }
}
