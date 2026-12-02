import type { PodEventLike, PodLike } from '@eve/shared';
import type { ClaimLike, RunnerKube } from '../runner-kube.js';

type Obj = Record<string, any>;

/**
 * An in-memory API server for the runner backends' specs: it keeps what the
 * worker creates and deletes, answers reads from that, and lets a spec set
 * how pods and claims behave.
 */
export class FakeRunnerKube implements RunnerKube {
  /** Every call, in order: [operation, namespace, name or selector]. */
  calls: string[][] = [];
  /** Every object created, in order (pods, claims, PVCs, custom objects). */
  created: Obj[] = [];
  crds = true;
  namespaces = new Set(['eve', 'eve-runners']);
  /** Warm pool replicas by pool name; a missing name is a pool not rendered. */
  pools: Record<string, number> = {};
  /** How a claim answers: Ready with its pod's IP, not yet, failed, or a cold sandbox assigned and Ready after `claimReadyAfterReads` reads. */
  claim: 'ready' | 'pending' | 'failed' | 'progressing' = 'ready';
  claimReadyAfterReads = 0;
  private claimReads = 0;
  /** The pod a Ready claim hands over; found by its labels at the claim's IP. */
  claimedPod: PodLike & { metadata: { labels?: Record<string, string> } } | null = null;
  /** A created pod's status when read (default: Ready with an IP). */
  podStatus: (pod: Obj, reads: number) => PodLike['status'] = () => readyStatus('10.2.0.9');
  /** Phase every pod reports once ready (podEnded reads it). */
  phase = 'Running';
  events: PodEventLike[] | null = [];
  /** Fails a create of this kind (Pod, PersistentVolumeClaim, sandboxclaims) with this error. */
  failCreate: Partial<Record<string, Error>> = {};
  /** Makes the next N pod reads fail with an API error that is not a 404 (a control-plane blip). */
  readPodFailures = 0;
  /** Pods already in the cluster when a test starts (spares, say), with metadata and status. */
  standing: Obj[] = [];
  /** Pod names whose next conditional annotate loses to another worker. */
  conflictOn = new Set<string>();
  private reads = new Map<string, number>();
  private gone = new Set<string>();

  /** Standing pods and created spare pods matching every `key=value` of a selector. */
  private matching(namespace: string, labelSelector: string): Obj[] {
    const pairs = labelSelector.split(',').map((term) => term.split('='));
    const spare = (o: Obj) => o.metadata?.labels?.['eve.horizon/spare'] === 'true';
    return [...this.standing, ...this.created.filter((o) => o.kind === 'Pod' && spare(o))]
      .filter((o) => (o.metadata?.namespace ?? namespace) === namespace && !this.gone.has(`${namespace}/${o.metadata?.name}`))
      .filter((o) => pairs.every(([k, v]) => o.metadata?.labels?.[k] === v));
  }

  async annotatePodIf(namespace: string, name: string, resourceVersion: string, annotations: Record<string, string>) {
    this.calls.push(['annotate Pod', namespace, name, ...Object.entries(annotations).map(([k, v]) => `${k}=${v}`)]);
    const pod = [...this.standing, ...this.created].find((o) => o.kind !== 'PersistentVolumeClaim' && o.metadata?.name === name);
    if (!pod || this.gone.has(`${namespace}/${name}`)) return 'gone' as const;
    if (this.conflictOn.delete(name) || (pod.metadata.resourceVersion ?? '1') !== resourceVersion) return 'conflict' as const;
    pod.metadata.annotations = { ...(pod.metadata.annotations ?? {}), ...annotations };
    pod.metadata.resourceVersion = String(Number(pod.metadata.resourceVersion ?? '1') + 1);
    return 'ok' as const;
  }

  created_(kind: string): Obj[] {
    return this.created.filter((o) => o.kind === kind);
  }

  deleted(kind: string): string[][] {
    return this.calls.filter((c) => c[0] === `delete ${kind}`);
  }

  async createPod(namespace: string, pod: Obj) {
    this.calls.push(['create Pod', namespace, pod.metadata?.name]);
    if (this.failCreate.Pod) throw this.failCreate.Pod;
    if (!this.namespaces.has(namespace)) throw Object.assign(new Error(`namespaces "${namespace}" not found`), { statusCode: 404 });
    this.created.push(pod);
  }

  async createPvc(namespace: string, pvc: Obj) {
    this.calls.push(['create PersistentVolumeClaim', namespace, pvc.metadata?.name]);
    if (this.failCreate.PersistentVolumeClaim) throw this.failCreate.PersistentVolumeClaim;
    this.created.push(pvc);
  }

  async readPod(namespace: string, name: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.calls.push(['read Pod', namespace, name]);
    if (this.readPodFailures > 0) {
      this.readPodFailures -= 1;
      throw Object.assign(new Error('the server is currently unable to handle the request'), { statusCode: 503 });
    }
    if (this.gone.has(`${namespace}/${name}`)) return null;
    if (this.claimedPod?.metadata?.name === name) return { ...this.claimedPod, status: { ...this.claimedPod.status, phase: this.phase } };
    const standing = this.standing.find((o) => o.metadata?.name === name);
    if (standing) return standing as PodLike;
    const pod = this.created.find((o) => o.kind === 'Pod' && o.metadata?.name === name && o.metadata?.namespace === namespace);
    if (!pod) return null;
    const key = `${namespace}/${name}`;
    const reads = (this.reads.get(key) ?? 0) + 1;
    this.reads.set(key, reads);
    const status = this.podStatus(pod, reads);
    return { ...pod, status: { ...status, phase: status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True') ? this.phase : status?.phase ?? 'Pending' } } as PodLike;
  }

  async listPods(namespace: string, labelSelector: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.calls.push(['list Pod', namespace, labelSelector]);
    const [key, value] = labelSelector.split('=');
    const pod = this.claimedPod;
    const claimed = pod && pod.metadata.labels?.[key] === value ? [{ ...pod, status: { ...pod.status, phase: this.phase } }] : [];
    const others = this.matching(namespace, labelSelector).map((o) => (o.status ? o : { ...o, status: readyStatus('10.3.0.1') }));
    return [...claimed, ...others] as PodLike[];
  }

  async deletePod(namespace: string, name: string, gracePeriodSeconds?: number) {
    this.calls.push(['delete Pod', namespace, name, ...(gracePeriodSeconds !== undefined ? [`grace=${gracePeriodSeconds}`] : [])]);
    this.gone.add(`${namespace}/${name}`);
  }

  /** Something else deleted the pod (its node reclaimed, an operator). */
  vanish(namespace: string, name: string) {
    this.gone.add(`${namespace}/${name}`);
  }

  async deletePvc(namespace: string, name: string) {
    this.calls.push(['delete PersistentVolumeClaim', namespace, name]);
  }

  async podEvents(namespace: string, podName: string) {
    this.calls.push(['list Event', namespace, podName]);
    return this.events;
  }

  async createCustom(namespace: string, plural: string, body: Obj) {
    this.calls.push([`create ${plural}`, namespace, body.metadata?.name]);
    if (this.failCreate[plural]) throw this.failCreate[plural];
    this.created.push(body);
  }

  async readCustom<T>(namespace: string, plural: string, name: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.calls.push([`get ${plural}`, namespace, name]);
    if (plural === 'sandboxwarmpools') {
      return (name in this.pools ? { metadata: { name }, spec: { replicas: this.pools[name] } } : null) as T | null;
    }
    if (plural === 'sandboxclaims') {
      if (this.gone.has(`${namespace}/claim/${name}`)) return null;
      const ip = this.claimedPod?.status?.podIP ?? '10.1.0.7';
      this.claimReads += 1;
      if (this.claim === 'progressing') {
        return (this.claimReads > this.claimReadyAfterReads
          ? { status: { conditions: [{ type: 'Ready', status: 'True' }], sandbox: { name: 'eve-runner-cold', podIPs: [ip] } } }
          : { status: { conditions: [{ type: 'Ready', status: 'False', reason: 'DependenciesNotReady' }], sandbox: { name: 'eve-runner-cold' } } }) as T;
      }
      const claim: ClaimLike = this.claim === 'ready'
        ? { status: { conditions: [{ type: 'Ready', status: 'True' }], sandbox: { name: 'eve-runner-x1', podIPs: [ip] } } }
        : this.claim === 'failed'
          ? { status: { conditions: [{ type: 'Ready', status: 'False', reason: 'InvalidMetadata' }] } }
          : { status: {} };
      return claim as T;
    }
    return null;
  }

  async deleteCustom(namespace: string, plural: string, name: string) {
    this.calls.push([`delete ${plural}`, namespace, name]);
    if (plural === 'sandboxclaims') this.gone.add(`${namespace}/claim/${name}`);
  }

  async groupVersionServed() {
    this.calls.push(['discovery']);
    return this.crds;
  }

  async namespaceExists(name: string) {
    this.calls.push(['read Namespace', name]);
    return this.namespaces.has(name);
  }
}

export function readyStatus(ip: string): NonNullable<PodLike['status']> {
  return {
    phase: 'Running',
    podIP: ip,
    conditions: [{ type: 'PodScheduled', status: 'True' }, { type: 'Ready', status: 'True' }],
    containerStatuses: [{ name: 'runner', ready: true, state: { running: {} } }],
  };
}

export function pendingStatus(reason = 'Unschedulable', message = '0/3 nodes are available: 3 Insufficient cpu.'): NonNullable<PodLike['status']> {
  return { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason, message }] };
}
