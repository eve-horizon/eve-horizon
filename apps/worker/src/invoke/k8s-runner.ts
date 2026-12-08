/**
 * Plain runner pods: the backend used when no SandboxClaim backend is
 * available, created and followed through the API (runner-kube.ts). The pod
 * comes from the one shared builder (`buildRunnerPod`), so it carries no
 * platform credential and starts the runner entrypoint. `execKubectl` stays
 * for the calls off a job's start path (templates, builders).
 */

import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { existsSync } from 'node:fs';
import {
  SAFE_TO_EVICT,
  buildRunnerPod,
  podWait,
  serviceHelperEnv,
  type PodLike,
  type PodWait,
  type RunnerResources,
  type RunnerRuntime,
} from '@eve/shared';
import type { RunnerPodBackend } from './runner-dispatch.js';
import { parseDurationMs, runnerKube } from './runner-kube.js';

const DEFAULT_NAMESPACE = 'eve';
const DEFAULT_WORKSPACE_SIZE = '10Gi';

export type RunnerResourceOverrides = RunnerResources;

type ExecResult = { stdout: string; stderr: string; exitCode: number };

/**
 * The worker image's kubeconfig for use inside a cluster
 * (docker/worker/in-cluster.kubeconfig): root-owned and read-only, naming only
 * the mounted service-account token and CA. Without a kubeconfig file, kubectl
 * uses in-cluster credentials only when its merged config equals the built-in
 * default; any override such as `--request-timeout` makes it differ, so
 * kubectl dialled localhost:8080 and every runner pod, template and builder
 * call failed. A pinned kubeconfig does not depend on that rule, and kubectl
 * never reads ~/.kube/config.
 */
export const IN_CLUSTER_KUBECONFIG = '/etc/eve/kube/in-cluster.kubeconfig';

const SERVICE_HOST = /^[A-Za-z0-9.:-]+$/;
const SERVICE_PORT = /^[0-9]{1,5}$/;

/**
 * kubectl's arguments and environment. An explicit KUBECONFIG (local
 * development, tests) wins. Inside a cluster with the image's kubeconfig
 * present, kubectl gets that file and the API server from
 * KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT, as in-cluster clients
 * use them. Neither carries a credential: the token is read from its file.
 */
export function kubectlInvocation(
  args: string[],
  source: NodeJS.ProcessEnv = process.env,
  fileExists: (path: string) => boolean = existsSync,
): { args: string[]; env: NodeJS.ProcessEnv } {
  // kubectl needs no service credential; the manifest on stdin carries none either.
  // KUBERC=off: no ~/.kube/kuberc can add default flags to kubectl's commands.
  const env = serviceHelperEnv({ KUBERC: 'off' }, source);
  const flags = ['--request-timeout=10s'];
  if (!source.KUBECONFIG && fileExists(IN_CLUSTER_KUBECONFIG)) {
    const host = source.KUBERNETES_SERVICE_HOST?.trim() ?? '';
    const port = source.KUBERNETES_SERVICE_PORT?.trim() ?? '';
    if (SERVICE_HOST.test(host) && SERVICE_PORT.test(port)) {
      env.KUBECONFIG = IN_CLUSTER_KUBECONFIG;
      flags.push(`--server=https://${host.includes(':') ? `[${host}]` : host}:${port}`);
    }
  }
  return { args: [...flags, ...args], env };
}

export function execKubectl(args: string[], input?: string, signal?: AbortSignal): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const invocation = kubectlInvocation(args);
    const child = spawn('kubectl', invocation.args, {
      env: invocation.env,
      signal,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ stdout, stderr, exitCode: code ?? 1 }));

    if (input) child.stdin.write(input);
    child.stdin.end();
  });
}

function normalizeNameRaw(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9-]/g, '-');
}

function shortHash(value: string): string {
  return createHash('sha1').update(value).digest('hex').slice(0, 8);
}

export function buildK8sName(base: string, hash: string, limit = 63): string {
  const normalized = normalizeNameRaw(base);
  const suffix = `-${hash}`;
  const maxBase = Math.max(1, limit - suffix.length);
  return `${normalized.slice(0, maxBase)}${suffix}`.slice(0, limit);
}

export function sanitizeLabelValue(value: string): string {
  const normalized = value.toLowerCase().replace(/[^a-z0-9-_.]/g, '-');
  const trimmed = normalized.replace(/^[^a-z0-9]+/, '').replace(/[^a-z0-9]+$/, '');
  return trimmed.slice(0, 63) || 'unknown';
}

export function runnerResourceNames(attemptId: string): { podName: string; pvcName: string } {
  const raw = normalizeNameRaw(attemptId);
  const hash = shortHash(attemptId);
  return { podName: buildK8sName(`eve-runner-${raw}`, hash), pvcName: buildK8sName(`eve-ws-${raw}`, hash) };
}

export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env: ${name}`);
  return value;
}

/** What a runner pod needs from its job, apart from the job itself (which arrives by POST). */
export interface RunnerPodPlan {
  toolchains?: string[];
  appClis?: Array<{ name: string; image: string }>;
  resources?: RunnerResourceOverrides;
  /** The org filesystem, only when the job's mount spec asks for one. */
  orgFs?: { readOnly: boolean } | null;
  /** Extra pod labels (allow-listed domain), set by the dispatcher. */
  labels?: Record<string, string>;
  /** The workspace: a claim per attempt (default), or a pod-local emptyDir. */
  workspace?: 'pvc' | 'emptyDir';
  /** Workspace size: the claim's (default EVE_K8S_WORKSPACE_SIZE), or an emptyDir's limit (default 10Gi). */
  workspaceSize?: string;
  /** Runtime class and its scheduling (instance setting runner.runtime_class). */
  runtime?: RunnerRuntime;
}

/**
 * The runner pod and its workspace claim, as a kubectl List. Kept as a
 * separate function so the pod's contents can be checked without a cluster.
 */
export function buildRunnerManifests(
  invocation: { jobId: string; attemptId: string; toolchains?: string[]; appClis?: Array<{ name: string; image: string }> },
  namespace: string,
  pvcName: string,
  podName: string,
  resources?: RunnerResourceOverrides,
  inboundKeySha256?: string,
  plan: Pick<RunnerPodPlan, 'orgFs' | 'labels' | 'workspace' | 'workspaceSize' | 'runtime'> = {},
): string {
  const labels = {
    'eve.type': 'runner',
    'eve.job_id': sanitizeLabelValue(invocation.jobId),
    'eve.attempt_id': sanitizeLabelValue(invocation.attemptId),
    ...(plan.labels ?? {}),
  };
  const annotations = { 'eve.job_id': invocation.jobId, 'eve.attempt_id': invocation.attemptId };
  const pvc = {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: { name: pvcName, namespace, labels: { 'eve.type': 'runner', 'eve.job_id': labels['eve.job_id'], 'eve.attempt_id': labels['eve.attempt_id'] }, annotations },
    spec: {
      accessModes: ['ReadWriteOnce'],
      resources: { requests: { storage: plan.workspaceSize ?? process.env.EVE_K8S_WORKSPACE_SIZE ?? DEFAULT_WORKSPACE_SIZE } },
    },
  };
  const pod = buildRunnerPod({
    name: podName,
    namespace,
    image: requiredEnv('EVE_RUNNER_IMAGE'),
    labels,
    // A pod running a job is never evicted by the cluster autoscaler to shrink a node.
    annotations: { ...annotations, [SAFE_TO_EVICT]: 'false' },
    inboundKeySha256,
    workspace: plan.workspace === 'emptyDir' ? { kind: 'emptyDir', sizeLimit: plan.workspaceSize ?? '10Gi' } : { kind: 'pvc', claimName: pvcName },
    orgFs: plan.orgFs ?? null,
    runtime: plan.runtime,
    toolchains: invocation.toolchains ?? [],
    appClis: invocation.appClis ?? [],
    resources,
    activeDeadlineSeconds: parseInt(process.env.EVE_K8S_ACTIVE_DEADLINE_SECONDS ?? '7200', 10),
  });
  return JSON.stringify({ apiVersion: 'v1', kind: 'List', items: plan.workspace === 'emptyDir' ? [pod] : [pvc, pod] });
}

type InitStatus = { name: string; imageID?: string; state?: { waiting?: { reason?: string; message?: string }; terminated?: { exitCode?: number; message?: string } } };

export function readToolchainInitStatuses(statuses: InitStatus[], toolchains: readonly string[]): Record<string, string> {
  const imageIds: Record<string, string> = {};
  for (const tc of toolchains) {
    const status = statuses.find((entry) => entry.name === `tc-${tc}`);
    if (status?.imageID) imageIds[tc] = status.imageID;
    const waiting = status?.state?.waiting;
    const terminated = status?.state?.terminated;
    if (waiting?.reason === 'ErrImagePull' || waiting?.reason === 'ImagePullBackOff' || (terminated && terminated.exitCode !== 0)) {
      const image = `${process.env.EVE_TOOLCHAIN_IMAGE_PREFIX ?? 'eve-horizon/toolchain-'}${tc}:${process.env.EVE_TOOLCHAIN_IMAGE_TAG ?? 'local'}`;
      throw new Error(`toolchain_unavailable: ${tc} init image ${image} failed: ${waiting?.message ?? terminated?.message ?? waiting?.reason ?? terminated?.exitCode}`);
    }
  }
  return imageIds;
}

export { parseDurationMs } from './runner-kube.js';

export type PodCreatedMeta = { runtime: string; pod_name: string; namespace: string; backend?: string; claim?: string; fallback?: string; toolchains?: Record<string, unknown> };

/** What a backend's start learned: the pod as it was when Ready, and when each step happened. */
export interface RunnerPodStartup {
  backend: 'pod' | 'sandbox' | 'spare';
  pod: PodLike | null;
  createRequested: number;
  created?: number;
  readySeen: number;
  fallback?: string;
  /** Time spent on a claim given up before this pod was created. */
  fallbackMs?: number;
}

/** The orchestrator fails an attempt that has not started this long after its claim (EVE_ORCH_ATTEMPT_INIT_TIMEOUT_SECONDS). */
const INIT_WATCHDOG_SECONDS = 300;

/**
 * How long the worker waits for a runner pod to become ready:
 * EVE_K8S_POD_READY_TIMEOUT (default 4m), held 30 s under the orchestrator's
 * init watchdog, so a pod that never becomes ready fails with its own reason
 * (unschedulable, pulling, a bad image) rather than the watchdog's.
 */
export function podReadyTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const wanted = parseDurationMs(env.EVE_K8S_POD_READY_TIMEOUT ?? '4m', 'EVE_K8S_POD_READY_TIMEOUT');
  const watchdog = Number.parseInt(env.EVE_ORCH_ATTEMPT_INIT_TIMEOUT_SECONDS ?? '', 10);
  const ceiling = ((Number.isFinite(watchdog) && watchdog > 60 ? watchdog : INIT_WATCHDOG_SECONDS) - 30) * 1000;
  return Math.min(wanted, ceiling);
}

/** A runner pod that will not become ready: the attempt fails with this, at once or at the ready timeout. */
export class RunnerPodNotReady extends Error {
  constructor(readonly podName: string, readonly wait: PodWait, waitedMs: number, timedOut: boolean) {
    super(timedOut
      ? `runner_pod_not_ready: runner pod ${podName} was not ready within ${Math.round(waitedMs / 1000)}s: ${wait.reason}`
      : `runner_pod_not_ready: runner pod ${podName} cannot start: ${wait.reason}`);
    this.name = 'RunnerPodNotReady';
  }
}

/**
 * Wait for a runner pod to be Ready with an IP, reading it every
 * EVE_K8S_POD_POLL_MS (default 250). Fails at once when the pod cannot start
 * (podWait's terminal reasons, a failed toolchain init container), and at the
 * ready timeout otherwise, with the last reason it was not ready. Each new
 * reason is passed to onWaiting.
 */
export async function waitForRunnerPod(opts: {
  namespace: string;
  podName: string;
  toolchains?: readonly string[];
  signal?: AbortSignal;
  onWaiting?: (wait: PodWait) => Promise<void> | void;
}): Promise<PodLike & { status: { podIP: string } }> {
  const kube = runnerKube();
  const timeoutMs = podReadyTimeoutMs();
  const pollMs = Number.parseInt(process.env.EVE_K8S_POD_POLL_MS ?? '250', 10);
  const started = Date.now();
  let last: PodWait = { stage: 'unscheduled', reason: 'waiting for the pod to appear', terminal: false };
  for (;;) {
    opts.signal?.throwIfAborted();
    let pod: PodLike | null | undefined;
    try {
      pod = await kube.readPod(opts.namespace, opts.podName, opts.signal);
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      // A passing API error: try again until the deadline, and say so if it lasts.
      pod = undefined;
      last = { stage: last.stage, reason: `cannot read the pod: ${err instanceof Error ? err.message : String(err)}`, terminal: false };
    }
    if (pod === null) {
      // Created, then gone: deleted, or its node was reclaimed. It will not become ready.
      throw new RunnerPodNotReady(opts.podName, { stage: 'ended', reason: 'the pod was deleted before it was ready (its node may have been reclaimed)', terminal: true }, Date.now() - started, false);
    }
    if (pod) {
      readToolchainInitStatuses((pod.status?.initContainerStatuses ?? []) as InitStatus[], opts.toolchains ?? []);
      const wait = podWait(pod);
      if (wait.stage === 'ready') return pod as PodLike & { status: { podIP: string } };
      if (wait.terminal) throw new RunnerPodNotReady(opts.podName, wait, Date.now() - started, false);
      if (wait.reason !== last.reason) {
        last = wait;
        await Promise.resolve(opts.onWaiting?.(wait)).catch(() => undefined);
      }
    }
    if (Date.now() - started >= timeoutMs) throw new RunnerPodNotReady(opts.podName, last, Date.now() - started, true);
    await delay(pollMs, undefined, { signal: opts.signal });
  }
}

/** A plain runner pod (with its workspace claim, when it has one), created and removed through the API. */
export function createPlainPodBackend(opts: {
  submit: { job_id: string; attempt_id: string };
  plan: RunnerPodPlan;
  inboundKeySha256: string;
  namespace?: string;
  onPodCreated?: (meta: PodCreatedMeta) => Promise<void>;
  onWaiting?: (wait: PodWait) => Promise<void> | void;
  fallback?: string;
}): RunnerPodBackend {
  const namespace = opts.namespace ?? process.env.EVE_K8S_NAMESPACE ?? DEFAULT_NAMESPACE;
  const usesClaim = opts.plan.workspace !== 'emptyDir';
  const { podName, pvcName } = runnerResourceNames(opts.submit.attempt_id);
  const toolchains = [...new Set(opts.plan.toolchains ?? [])];
  const invocation = { jobId: opts.submit.job_id, attemptId: opts.submit.attempt_id, toolchains, appClis: opts.plan.appClis };
  const kube = () => runnerKube();

  return {
    async start(signal) {
      signal?.throwIfAborted();
      const manifest = JSON.parse(buildRunnerManifests(invocation, namespace, pvcName, podName, opts.plan.resources, opts.inboundKeySha256, opts.plan)) as { items: Array<Record<string, unknown> & { kind: string }> };
      const createRequested = Date.now();
      for (const item of manifest.items) {
        if (item.kind === 'PersistentVolumeClaim') await kube().createPvc(namespace, item);
        else await kube().createPod(namespace, item);
      }
      const created = Date.now();
      await opts.onPodCreated?.({ runtime: 'k8s', backend: 'pod', pod_name: podName, namespace, ...(opts.fallback ? { fallback: opts.fallback } : {}) });

      const pod = await waitForRunnerPod({ namespace, podName, toolchains, signal, onWaiting: opts.onWaiting });
      const readySeen = Date.now();
      if (toolchains.length > 0) {
        const imageIds = readToolchainInitStatuses((pod.status?.initContainerStatuses ?? []) as InitStatus[], toolchains);
        const missing = toolchains.find((tc) => !imageIds[tc]);
        if (missing) throw new Error(`toolchain_unavailable: ${missing} init imageID is missing from ready pod ${podName}`);
        await opts.onPodCreated?.({ runtime: 'k8s', backend: 'pod', pod_name: podName, namespace,
          toolchains: { requested: toolchains, resolved: toolchains, image_ids: imageIds } });
      }
      return {
        ip: pod.status.podIP,
        podName,
        namespace,
        startup: { backend: 'pod', pod, createRequested, created, readySeen, ...(opts.fallback ? { fallback: opts.fallback } : {}) },
      };
    },

    async podEnded() {
      // An API error is not an answer: keep polling (a control-plane blip must not end a running job).
      let pod: PodLike | null;
      try {
        pod = await kube().readPod(namespace, podName);
      } catch (err) {
        console.warn(`[runner] could not read pod ${podName}, polling on: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
      const phase = pod?.status?.phase;
      return !pod || phase === 'Succeeded' || phase === 'Failed';
    },

    async stop(cancelled) {
      try {
        await kube().deletePod(namespace, podName, cancelled ? 5 : undefined);
      } catch (err) {
        console.error(`Failed to delete pod ${podName}: ${err instanceof Error ? err.message : err}`);
      }
      if (!usesClaim) return;
      try {
        await kube().deletePvc(namespace, pvcName);
      } catch (err) {
        console.error(`Failed to delete PVC ${pvcName}: ${err instanceof Error ? err.message : err}`);
      }
    },
  };
}
