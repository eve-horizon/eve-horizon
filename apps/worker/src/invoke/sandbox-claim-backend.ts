/**
 * Runner pods through kubernetes-sigs/agent-sandbox: a SandboxClaim on the
 * job class's warm pool, in the runner namespace. The worker needs only
 * create, get, watch and delete on sandboxclaims there, get and list on
 * templates and pools, and get and list on pods; nothing on sandboxes.
 *
 * The claimed pod is found by the attempt label the claim puts on it, at the
 * IP the claim reports, never by the sandbox's name: agent-sandbox may name a
 * pod apart from its sandbox (the Sandbox's `agents.x-k8s.io/pod-name`
 * annotation), and v1.0.11 labels a warm pod just after the claim is Ready.
 *
 * Every call goes straight to the API (runner-kube.ts). What discovery finds
 * (the CRDs, a class's pool size, the runner namespace) is kept for five
 * minutes and then refreshed in the background, so no job waits on it after
 * the worker's first.
 */

import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import {
  podWait,
  RUNNER_LABELS,
  RUNNER_POOL_KEY_SHA256_ENV,
  SANDBOX_API_VERSION,
  buildRunnerSandboxClaim,
  runnerJobLabels,
  runnerTemplateName,
  type PodLike,
  type PodWait,
  type RunnerClass,
} from '@eve/shared';
import { isK8sConflict } from '../deployer/k8s-error.js';
import { RunnerPodNotReady, podReadyTimeoutMs, type RunnerPodStartup } from './k8s-runner.js';
import type { RunnerPodBackend } from './runner-dispatch.js';
import { parseDurationMs, runnerKube, type ClaimLike } from './runner-kube.js';

/** A claim that is not usable: the caller deletes it and falls back to a plain pod. */
export class SandboxClaimUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxClaimUnavailable';
  }
}

const DISCOVERY_FRESH_MS = 5 * 60 * 1000;

/** Ready=False reasons (agent-sandbox v1.0.11) a claim does not recover from; others are transient. */
const TERMINAL_CLAIM_REASONS = new Set([
  'TemplateNotFound', 'WarmPoolNotFound', 'InvalidMetadata', 'EnvVarsInjectionRejected',
  'VolumeClaimTemplatesError', 'ClaimExpired', 'SandboxExpired', 'InvalidConfiguration', 'PodFailed',
]);

/**
 * A discovered value: read once, then served from memory, and refreshed in
 * the background once it is older than DISCOVERY_FRESH_MS (the old value is
 * served meanwhile). A read that fails (an API error, not an answer) is never
 * remembered: with nothing remembered yet the caller gets `fallback` and the
 * next call reads again; with an older value, that value stays. A value
 * `keep` refuses is not remembered either.
 */
class Discovered<T> {
  private entry: { value: T; at: number } | null = null;
  private refreshing: Promise<T> | null = null;

  constructor(
    private readonly read: () => Promise<T>,
    private readonly fallback: T,
    private readonly keep: (value: T) => boolean = () => true,
  ) {}

  async get(): Promise<T> {
    if (this.entry) {
      if (Date.now() - this.entry.at >= DISCOVERY_FRESH_MS) void this.refresh().catch(() => undefined);
      return this.entry.value;
    }
    return this.refresh().catch(() => this.fallback);
  }

  private refresh(): Promise<T> {
    this.refreshing ??= this.read()
      .then((value) => {
        if (this.keep(value)) this.entry = { value, at: Date.now() };
        return value;
      })
      .finally(() => { this.refreshing = null; });
    return this.refreshing;
  }
}

const crdsServed = () => new Discovered(() => runnerKube().groupVersionServed(SANDBOX_API_VERSION), false);
let crds = crdsServed();
const pools = new Map<string, Discovered<number | null>>();
const namespaces = new Map<string, Discovered<boolean | null>>();

/** Whether the agent-sandbox extension CRDs are served (API discovery; needs no RBAC). */
export async function sandboxCrdsPresent(): Promise<boolean> {
  if (process.env.EVE_SANDBOX_BACKEND === 'off') return false;
  return crds.get();
}

/**
 * The size of the class's warm pool in the runner namespace, or null when it
 * has not been rendered. A pool of 0 holds no warm pod, so a claim on it
 * would only wait for a cold one: the dispatcher creates the pod directly.
 */
export async function sandboxPoolSize(namespace: string, jobClass: RunnerClass): Promise<number | null> {
  const key = `${namespace}/${jobClass}`;
  let pool = pools.get(key);
  if (!pool) {
    pool = new Discovered(async () => {
      // Not found (null) is an answer and is remembered; an API error is not.
      const found = await runnerKube().readCustom<{ spec?: { replicas?: unknown } }>(namespace, 'sandboxwarmpools', runnerTemplateName(jobClass));
      if (!found) return null;
      // The CRD defaults replicas to 1.
      return typeof found.spec?.replicas === 'number' ? found.spec.replicas : 1;
    }, null);
    pools.set(key, pool);
  }
  return pool.get();
}

/**
 * Whether the runner namespace exists. Only a NotFound answer counts as
 * missing (any other failure is left to the pod or claim to report); only a
 * namespace seen is remembered.
 */
export async function runnerNamespaceExists(namespace: string): Promise<boolean> {
  let seen = namespaces.get(namespace);
  if (!seen) {
    seen = new Discovered(() => runnerKube().namespaceExists(namespace), null, (value) => value === true);
    namespaces.set(namespace, seen);
  }
  return (await seen.get()) !== false;
}

/** Forget cached discovery (tests, and after a reconcile). */
export function resetSandboxDiscovery(): void {
  crds = crdsServed();
  pools.clear();
  namespaces.clear();
}


export function sandboxClaimName(attemptId: string): string {
  const raw = attemptId.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const hash = createHash('sha1').update(attemptId).digest('hex').slice(0, 8);
  return `eve-${raw}`.slice(0, 63 - 9).replace(/-+$/, '') + `-${hash}`;
}

export function createSandboxClaimBackend(opts: {
  namespace: string;
  jobClass: RunnerClass;
  submit: { job_id: string; attempt_id: string; project_id: string };
  timeoutSeconds: number;
  /** SHA-256 of the worker's pool key: a claimed pod from a template with another key is not used. */
  poolKeySha256?: string;
  onPodCreated?: (meta: { runtime: string; backend: string; pod_name: string; namespace: string; claim: string }) => Promise<void>;
  /** Each new reason a cold claim's pod is not ready yet (recorded so a stuck start says why). */
  onWaiting?: (wait: PodWait) => Promise<void> | void;
}): RunnerPodBackend & { claimName: string } {
  const claimName = sandboxClaimName(opts.submit.attempt_id);
  const attemptLabel = runnerJobLabels({ projectId: opts.submit.project_id, attemptId: opts.submit.attempt_id, jobClass: opts.jobClass })[RUNNER_LABELS.attemptId];
  const kube = () => runnerKube();
  let podName: string | null = null;

  /**
   * The pod carrying this attempt's label at the claim's IP, once the claim
   * has labelled it. A pod whose template carried another pool key (one
   * warmed before the key changed, not yet replaced) is not usable.
   */
  async function claimedPod(ip: string, signal?: AbortSignal): Promise<PodLike | null> {
    const pods = await kube().listPods(opts.namespace, `${RUNNER_LABELS.attemptId}=${attemptLabel}`, signal).catch((err) => {
      if (signal?.aborted) throw err;
      return [] as PodLike[];
    });
    const pod = (pods as PodLike[]).find((item) => item.status?.podIP === ip || item.status?.podIPs?.some((entry) => entry.ip === ip));
    if (!pod?.metadata?.name) return null;
    if (opts.poolKeySha256) {
      const runner = pod.spec?.containers?.find((container) => container.name === 'runner') ?? pod.spec?.containers?.[0];
      const held = runner?.env?.find((entry) => entry.name === RUNNER_POOL_KEY_SHA256_ENV)?.value;
      if (held !== opts.poolKeySha256) {
        throw new SandboxClaimUnavailable(`SandboxClaim ${claimName} got pod ${pod.metadata.name} from a template with another pool key`);
      }
    }
    return pod;
  }
  const claimTimeoutMs = parseDurationMs(process.env.EVE_SANDBOX_CLAIM_TIMEOUT ?? '10s', 'EVE_SANDBOX_CLAIM_TIMEOUT');
  const pollMs = parseInt(process.env.EVE_SANDBOX_CLAIM_POLL_MS ?? '100', 10);

  return {
    claimName,
    async start(signal) {
      signal?.throwIfAborted();
      const claim = buildRunnerSandboxClaim({
        name: claimName,
        namespace: opts.namespace,
        jobClass: opts.jobClass,
        projectId: opts.submit.project_id,
        attemptId: opts.submit.attempt_id,
        jobId: opts.submit.job_id,
        timeoutSeconds: opts.timeoutSeconds,
      });
      const createRequested = Date.now();
      try {
        await kube().createCustom(opts.namespace, 'sandboxclaims', claim);
      } catch (err) {
        // This attempt's claim already exists (a retried dispatch): follow it.
        if (!isK8sConflict(err)) {
          throw new SandboxClaimUnavailable(`SandboxClaim ${claimName} was not created: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const created = Date.now();

      // A claim the controller has not taken up within EVE_SANDBOX_CLAIM_TIMEOUT
      // is given up for a plain pod (a controller outage costs latency, never
      // the job). Once it has assigned a sandbox that is still starting (a cold
      // one, when the pool had no free pod) the claim is progressing: a plain
      // pod would only boot beside it, so it has until the pod ready timeout,
      // one deadline from the claim's creation, and then fails with its pod's
      // own reason rather than start a second pod past the init watchdog.
      let deadline = createRequested + claimTimeoutMs;
      let progressing: { sandbox: string } | null = null;
      let last: PodWait = { stage: 'unscheduled', reason: 'waiting for the claim to be taken up', terminal: false };
      while (Date.now() < deadline) {
        const found = await kube().readCustom<ClaimLike>(opts.namespace, 'sandboxclaims', claimName, signal).catch((err) => {
          if (signal?.aborted) throw err;
          return null;
        });
        const status = found?.status;
        const ready = status?.conditions?.find((c) => c.type === 'Ready');
        if (ready?.status === 'False' && ready.reason && TERMINAL_CLAIM_REASONS.has(ready.reason)) {
          throw new SandboxClaimUnavailable(`SandboxClaim ${claimName} failed: ${ready.reason}${ready.message ? ` (${ready.message})` : ''}`);
        }
        if (!progressing && status?.sandbox?.name && ready?.status === 'False') {
          progressing = { sandbox: status.sandbox.name };
          deadline = Math.max(deadline, createRequested + podReadyTimeoutMs());
        }
        if (progressing && ready?.status !== 'True') {
          // The cold sandbox's pod is named after it: say why it is not ready, as for a plain pod.
          const pod = await kube().readPod(opts.namespace, progressing.sandbox, signal).catch(() => null);
          const wait = pod ? podWait(pod) : { stage: 'starting' as const, reason: `claim not ready: ${ready?.reason ?? 'pending'}${ready?.message ? ` (${ready.message})` : ''}`, terminal: false };
          if (wait.terminal) throw new RunnerPodNotReady(progressing.sandbox, wait, Date.now() - createRequested, false);
          if (wait.reason !== last.reason) {
            last = wait;
            await Promise.resolve(opts.onWaiting?.(wait)).catch(() => undefined);
          }
        }
        const ip = status?.sandbox?.podIPs?.[0];
        const pod = ready?.status === 'True' && ip ? await claimedPod(ip, signal) : null;
        if (ip && pod?.metadata?.name) {
          podName = pod.metadata.name;
          const readySeen = Date.now();
          await opts.onPodCreated?.({ runtime: 'k8s', backend: 'sandbox', pod_name: podName, namespace: opts.namespace, claim: claimName });
          const startup: RunnerPodStartup = {
            backend: 'sandbox',
            pod: { ...pod, metadata: { ...pod.metadata, namespace: opts.namespace } },
            createRequested,
            created,
            readySeen,
          };
          return { ip, podName, namespace: opts.namespace, startup };
        }
        await delay(pollMs, undefined, { signal });
      }
      if (progressing) throw new RunnerPodNotReady(progressing.sandbox, last, Date.now() - createRequested, true);
      throw new SandboxClaimUnavailable(`SandboxClaim ${claimName} was not Ready with its labelled pod within ${claimTimeoutMs}ms`);
    },

    async podEnded() {
      // An API error is not an answer: keep polling (a control-plane blip must not end a running job).
      try {
        if (podName) {
          const pod = await kube().readPod(opts.namespace, podName);
          const phase = pod?.status?.phase;
          return !pod || phase === 'Succeeded' || phase === 'Failed';
        }
        return (await kube().readCustom(opts.namespace, 'sandboxclaims', claimName)) === null;
      } catch (err) {
        console.warn(`[runner] could not read ${podName ? `pod ${podName}` : `claim ${claimName}`}, polling on: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    },

    async stop() {
      // Deleting the claim removes its sandbox and pod; a failed claim is never left to adopt a pod later.
      try {
        await kube().deleteCustom(opts.namespace, 'sandboxclaims', claimName);
      } catch (err) {
        console.error(`Failed to delete SandboxClaim ${claimName}: ${err instanceof Error ? err.message : err}`);
      }
    },
  };
}
