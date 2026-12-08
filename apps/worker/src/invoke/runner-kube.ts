/**
 * The Kubernetes calls the worker makes to start, follow and remove runner
 * pods and SandboxClaims: straight to the API server through
 * `@kubernetes/client-node` (the deployer's client), not through `kubectl`.
 *
 * These calls sit on every job's start path, where a `kubectl` process
 * (spawn, config load, API discovery, a new TLS session) costs a few hundred
 * milliseconds each and a warm start makes four to six of them. A direct call
 * costs a few milliseconds. Each call has its own deadline
 * (`EVE_K8S_REQUEST_TIMEOUT`, default 10s), as `kubectl --request-timeout`
 * had. Not-found answers are returned as null (reads) or ignored (deletes).
 *
 * The client library is loaded only when a worker first needs it: runner
 * pods import this module (through the invoke service) but never call it,
 * and the library is some 700 files, each read slowly under gVisor at every
 * runner's boot.
 */

import type * as k8s from '@kubernetes/client-node';
import { SANDBOX_API_GROUP, SANDBOX_API_VERSION, type PodEventLike, type PodLike } from '@eve/shared';
import { isK8sConflict, isK8sNotFound, wrapK8sError } from '../deployer/k8s-error.js';

const SANDBOX_VERSION = SANDBOX_API_VERSION.split('/')[1];

let clientLibrary: typeof k8s | null = null;

/** The client library, loaded on first use (see above). */
function client(): typeof k8s {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  clientLibrary ??= require('@kubernetes/client-node') as typeof k8s;
  return clientLibrary;
}

/** A duration setting: `250ms`, `10s` or `5m`. */
export function parseDurationMs(value: string, name: string): number {
  const duration = /^(\d+)(ms|s|m)$/.exec(value);
  if (!duration) throw new Error(`Invalid ${name}: ${value}`);
  return Number(duration[1]) * (duration[2] === 'm' ? 60_000 : duration[2] === 's' ? 1_000 : 1);
}

export type ClaimLike = {
  metadata?: { name?: string };
  status?: {
    conditions?: Array<{ type: string; status: string; reason?: string; message?: string }>;
    sandbox?: { name?: string; podIPs?: string[] };
  };
};

export interface RunnerKube {
  createPod(namespace: string, pod: Record<string, unknown>): Promise<void>;
  createPvc(namespace: string, pvc: Record<string, unknown>): Promise<void>;
  readPod(namespace: string, name: string, signal?: AbortSignal): Promise<PodLike | null>;
  listPods(namespace: string, labelSelector: string, signal?: AbortSignal): Promise<PodLike[]>;
  deletePod(namespace: string, name: string, gracePeriodSeconds?: number): Promise<void>;
  /**
   * Set annotations on a pod only while it is still at `resourceVersion`:
   * 'ok', 'conflict' (it changed: another worker got there first), or 'gone'.
   * Annotations only, never labels: a running pod's labels feed its network
   * identity, which some network layers apply late.
   */
  annotatePodIf(namespace: string, name: string, resourceVersion: string, annotations: Record<string, string>): Promise<'ok' | 'conflict' | 'gone'>;
  deletePvc(namespace: string, name: string): Promise<void>;
  /** The pod's events, oldest first; null when they cannot be read (no rights, API error). */
  podEvents(namespace: string, podName: string): Promise<PodEventLike[] | null>;
  createCustom(namespace: string, plural: string, body: Record<string, unknown>): Promise<void>;
  readCustom<T = Record<string, unknown>>(namespace: string, plural: string, name: string, signal?: AbortSignal): Promise<T | null>;
  deleteCustom(namespace: string, plural: string, name: string): Promise<void>;
  /** Whether an API group version (`group/version`) is served (discovery). */
  groupVersionServed(groupVersion: string): Promise<boolean>;
  /** Whether a namespace exists: null when the answer is neither yes nor not-found. */
  namespaceExists(name: string): Promise<boolean | null>;
}

function requestTimeoutMs(): number {
  return parseDurationMs(process.env.EVE_K8S_REQUEST_TIMEOUT ?? '10s', 'EVE_K8S_REQUEST_TIMEOUT');
}

/** One API call with its own deadline and the job's cancellation. */
async function call<T>(what: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const ms = requestTimeoutMs();
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Kubernetes API ${what} timed out after ${ms}ms`)), ms);
        if (signal) {
          onAbort = () => reject(signal.reason ?? new Error('aborted'));
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

class ClientRunnerKube implements RunnerKube {
  private readonly core: k8s.CoreV1Api;
  private readonly custom: k8s.CustomObjectsApi;
  private readonly apis: k8s.ApisApi;

  constructor(kc: k8s.KubeConfig) {
    const lib = client();
    this.core = kc.makeApiClient(lib.CoreV1Api);
    this.custom = kc.makeApiClient(lib.CustomObjectsApi);
    this.apis = kc.makeApiClient(lib.ApisApi);
  }

  async createPod(namespace: string, pod: Record<string, unknown>) {
    try {
      const body = sendable(pod, 'V1Pod');
      await call('create pod', () => this.core.createNamespacedPod(namespace, body as k8s.V1Pod));
    } catch (err) {
      throw wrapK8sError(err, 'create', { kind: 'Pod', name: (pod.metadata as { name?: string })?.name, namespace });
    }
  }

  async createPvc(namespace: string, pvc: Record<string, unknown>) {
    try {
      const body = sendable(pvc, 'V1PersistentVolumeClaim');
      await call('create claim', () => this.core.createNamespacedPersistentVolumeClaim(namespace, body as k8s.V1PersistentVolumeClaim));
    } catch (err) {
      throw wrapK8sError(err, 'create', { kind: 'PersistentVolumeClaim', name: (pvc.metadata as { name?: string })?.name, namespace });
    }
  }

  async readPod(namespace: string, name: string, signal?: AbortSignal) {
    try {
      return (await call('read pod', () => this.core.readNamespacedPod(name, namespace), signal)).body as PodLike;
    } catch (err) {
      if (isK8sNotFound(err)) return null;
      if (signal?.aborted) throw err;
      throw wrapK8sError(err, 'get', { kind: 'Pod', name, namespace });
    }
  }

  async listPods(namespace: string, labelSelector: string, signal?: AbortSignal) {
    try {
      const response = await call('list pods', () => this.core.listNamespacedPod(namespace, undefined, undefined, undefined, undefined, labelSelector), signal);
      return (response.body.items ?? []) as PodLike[];
    } catch (err) {
      if (signal?.aborted) throw err;
      throw wrapK8sError(err, 'list', { kind: 'Pod', namespace });
    }
  }

  async deletePod(namespace: string, name: string, gracePeriodSeconds?: number) {
    try {
      await call('delete pod', () => this.core.deleteNamespacedPod(name, namespace, undefined, undefined, gracePeriodSeconds));
    } catch (err) {
      if (!isK8sNotFound(err)) throw wrapK8sError(err, 'delete', { kind: 'Pod', name, namespace });
    }
  }

  async annotatePodIf(namespace: string, name: string, resourceVersion: string, annotations: Record<string, string>) {
    try {
      await call('annotate pod', () => this.core.patchNamespacedPod(
        name,
        namespace,
        { metadata: { resourceVersion, annotations } },
        undefined, undefined, undefined, undefined, undefined,
        { headers: { 'Content-Type': 'application/merge-patch+json' } },
      ));
      return 'ok' as const;
    } catch (err) {
      if (isK8sNotFound(err)) return 'gone' as const;
      if (isK8sConflict(err)) return 'conflict' as const;
      throw wrapK8sError(err, 'patch', { kind: 'Pod', name, namespace });
    }
  }

  async deletePvc(namespace: string, name: string) {
    try {
      await call('delete claim', () => this.core.deleteNamespacedPersistentVolumeClaim(name, namespace));
    } catch (err) {
      if (!isK8sNotFound(err)) throw wrapK8sError(err, 'delete', { kind: 'PersistentVolumeClaim', name, namespace });
    }
  }

  async podEvents(namespace: string, podName: string) {
    try {
      const fieldSelector = `involvedObject.kind=Pod,involvedObject.name=${podName}`;
      const response = await call('list events', () => this.core.listNamespacedEvent(namespace, undefined, undefined, undefined, fieldSelector));
      return (response.body.items ?? [])
        .slice()
        .sort((a, b) => eventTime(a) - eventTime(b))
        .map((e) => ({ reason: e.reason, message: e.message, involvedObject: { fieldPath: e.involvedObject?.fieldPath } }));
    } catch {
      return null;
    }
  }

  async createCustom(namespace: string, plural: string, body: Record<string, unknown>) {
    try {
      await call(`create ${plural}`, () => this.custom.createNamespacedCustomObject(SANDBOX_API_GROUP, SANDBOX_VERSION, namespace, plural, body));
    } catch (err) {
      throw wrapK8sError(err, 'create', { kind: plural, name: (body.metadata as { name?: string })?.name, namespace });
    }
  }

  async readCustom<T>(namespace: string, plural: string, name: string, signal?: AbortSignal) {
    try {
      return (await call(`get ${plural}`, () => this.custom.getNamespacedCustomObject(SANDBOX_API_GROUP, SANDBOX_VERSION, namespace, plural, name), signal)).body as T;
    } catch (err) {
      if (isK8sNotFound(err)) return null;
      if (signal?.aborted) throw err;
      throw wrapK8sError(err, 'get', { kind: plural, name, namespace });
    }
  }

  async deleteCustom(namespace: string, plural: string, name: string) {
    try {
      await call(`delete ${plural}`, () => this.custom.deleteNamespacedCustomObject(SANDBOX_API_GROUP, SANDBOX_VERSION, namespace, plural, name));
    } catch (err) {
      if (!isK8sNotFound(err)) throw wrapK8sError(err, 'delete', { kind: plural, name, namespace });
    }
  }

  async groupVersionServed(groupVersion: string) {
    const response = await call('discovery', () => this.apis.getAPIVersions());
    return (response.body.groups ?? []).some((g) => (g.versions ?? []).some((v) => v.groupVersion === groupVersion));
  }

  async namespaceExists(name: string) {
    try {
      await call('read namespace', () => this.core.readNamespace(name));
      return true;
    } catch (err) {
      return isK8sNotFound(err) ? false : null;
    }
  }
}

/**
 * Where `value` and `wire` differ, as JSON (key order aside), or null when
 * they are the same: the paths of fields the client's serializer would drop,
 * rename or change.
 */
export function serializationLoss(value: unknown, wire: unknown, path = ''): string[] {
  const a = JSON.parse(JSON.stringify(value ?? null)) as unknown;
  const b = JSON.parse(JSON.stringify(wire ?? null)) as unknown;
  const out: string[] = [];
  const walk = (x: unknown, y: unknown, at: string) => {
    if (Array.isArray(x) || Array.isArray(y)) {
      if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) { out.push(at || '/'); return; }
      x.forEach((item, i) => walk(item, y[i], `${at}[${i}]`));
      return;
    }
    if (x && y && typeof x === 'object' && typeof y === 'object') {
      for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
        walk((x as Record<string, unknown>)[key], (y as Record<string, unknown>)[key], `${at}.${key}`);
      }
      return;
    }
    if (x !== y) out.push(at || '/');
  };
  walk(a, b, path);
  return out;
}

/**
 * The body the client would send for `value` as `type`. A runner pod is sent
 * only when nothing of it would be lost: the client's generated model drops
 * fields it does not know, and a lost field could be a security setting.
 */
function sendable(value: Record<string, unknown>, type: string): Record<string, unknown> {
  const wire = client().ObjectSerializer.serialize(value, type) as Record<string, unknown>;
  const lost = serializationLoss(value, wire);
  if (lost.length > 0) {
    throw new Error(`Refusing to send a ${type} the Kubernetes client would change at ${lost.slice(0, 5).join(', ')}`);
  }
  return value;
}

function eventTime(e: k8s.CoreV1Event): number {
  const at = e.eventTime ?? e.lastTimestamp ?? e.firstTimestamp ?? e.metadata?.creationTimestamp;
  const ms = at ? new Date(at as unknown as string).getTime() : 0;
  return Number.isFinite(ms) ? ms : 0;
}

let instance: RunnerKube | null = null;

/**
 * The worker's runner Kubernetes access. Inside a cluster (and with no
 * KUBECONFIG) only the mounted service-account credentials are used, never a
 * ~/.kube/config, as the worker's kubectl is pinned to them; elsewhere
 * (development, tests) the usual KUBECONFIG lookup.
 */
export function runnerKube(): RunnerKube {
  if (!instance) {
    const kc = new (client().KubeConfig)();
    if (process.env.KUBERNETES_SERVICE_HOST && !process.env.KUBECONFIG) kc.loadFromCluster();
    else kc.loadFromDefault();
    instance = new ClientRunnerKube(kc);
  }
  return instance;
}

/** Replace the runner Kubernetes access (tests); null restores the real one. */
export function setRunnerKube(kube: RunnerKube | null): void {
  instance = kube;
}
