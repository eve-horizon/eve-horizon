import { createHash, randomBytes } from 'node:crypto';
import {
  RUNNER_LABELS,
  SAFE_TO_EVICT,
  SPARE_BUILD_LABEL,
  SPARE_LABEL,
  SPARE_TAKEN_ANNOTATION,
  buildRunnerPod,
  labelValue,
  runnerClassLabels,
  runnerClassResources,
  runnerSpareKey,
  runnerWorkspace,
  type PodLike,
  type RunnerClass,
  type RunnerRuntime,
} from '@eve/shared';
import { buildK8sName, requiredEnv } from './k8s-runner.js';
import { runnerKube } from './runner-kube.js';

/**
 * Spare runner pods (runner-pods.md, spares). A spare is the plain pod a job
 * of its project and class would get, created ahead with that project's
 * labels and no job: nothing has run in it, its network identity is final
 * from its first packet, and it probes its egress at boot. A worker takes one
 * for a job by annotating it under an optimistic lock (never by relabelling),
 * submits with a key derived from the pool key and the pod's name, and the
 * pod runs that one job and ends, like any plain pod. A spare not taken
 * within its idle life exits.
 */

export interface SpareSettings {
  /** Spares to keep per active project for this class; 0 turns them off. */
  count: number;
  idleSeconds: number;
  maxTotal: number;
}

export interface TakenSpare {
  podName: string;
  ip: string;
  key: string;
  pod: PodLike;
}

const ENDED = new Set(['Succeeded', 'Failed']);

/** A pod as listed, with the metadata a spare is chosen and taken by. */
type SparePod = PodLike & {
  metadata?: PodLike['metadata'] & {
    uid?: string;
    resourceVersion?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    deletionTimestamp?: string | Date | null;
  };
};

/** Margin before a spare's idle exit inside which it is no longer taken. */
const IDLE_EXIT_MARGIN_SECONDS = 60;

/**
 * What a spare was built from: the runner image, the pool key it trusts and
 * the runtime class. A spare is taken only by a worker with the same build,
 * so after an upgrade no job runs on an old image; older spares are deleted.
 */
export function spareBuild(poolKeySha256: string, runtime?: RunnerRuntime): string {
  return createHash('sha256')
    .update([requiredEnv('EVE_RUNNER_IMAGE'), poolKeySha256, runtime?.runtimeClassName ?? ''].join('|'))
    .digest('hex')
    .slice(0, 16);
}

/** A plain runner pod's deadline (EVE_K8S_ACTIVE_DEADLINE_SECONDS): a spare gets its idle life on top. */
function plainDeadlineSeconds(): number {
  return parseInt(process.env.EVE_K8S_ACTIVE_DEADLINE_SECONDS ?? '7200', 10);
}

function spareSelector(projectId: string, jobClass: RunnerClass): string {
  return `${SPARE_LABEL}=true,${RUNNER_LABELS.projectId}=${labelValue(projectId)},${RUNNER_LABELS.jobClass}=${jobClass}`;
}

function ready(pod: SparePod): boolean {
  return pod.status?.phase === 'Running'
    && Boolean(pod.status?.podIP)
    && (pod.status?.conditions ?? []).some((c) => c.type === 'Ready' && c.status === 'True')
    && !pod.metadata?.deletionTimestamp;
}

function untaken(pod: SparePod): boolean {
  return !pod.metadata?.annotations?.[SPARE_TAKEN_ANNOTATION];
}

function created(pod: SparePod): number {
  const at = pod.metadata?.creationTimestamp;
  return at ? new Date(at).getTime() : 0;
}

/**
 * Take a Ready spare of this project and class for an attempt, or null. The
 * annotate carries the pod's resourceVersion, so of two workers reaching for
 * one spare exactly one wins; the loser tries the next. The pod is read again
 * after the take: one whose UID, IP or phase changed is deleted, not used.
 */
export async function takeSpare(opts: {
  namespace: string;
  projectId: string;
  jobClass: RunnerClass;
  jobId: string;
  attemptId: string;
  poolKey: string;
  /** spareBuild() of this worker: only spares built the same way are taken. */
  build: string;
  idleSeconds: number;
  signal?: AbortSignal;
}): Promise<TakenSpare | null> {
  const kube = runnerKube();
  // A spare close to its idle exit could end between the take and the submit.
  const freshSince = Date.now() - (opts.idleSeconds - IDLE_EXIT_MARGIN_SECONDS) * 1000;
  const pods = (await kube.listPods(opts.namespace, spareSelector(opts.projectId, opts.jobClass), opts.signal) as SparePod[])
    .filter((pod) => ready(pod) && untaken(pod) && pod.metadata?.labels?.[SPARE_BUILD_LABEL] === opts.build && created(pod) > freshSince)
    .sort((a, b) => created(b) - created(a));
  for (const pod of pods) {
    const name = pod.metadata?.name;
    const version = pod.metadata?.resourceVersion;
    if (!name || !version) continue;
    const took = await kube.annotatePodIf(opts.namespace, name, version, {
      [SPARE_TAKEN_ANNOTATION]: opts.attemptId,
      // The reaper and operators follow a job's pod by these, as for a plain pod.
      'eve.attempt_id': opts.attemptId,
      'eve.job_id': opts.jobId,
      // A pod running a job is never evicted to shrink a node.
      [SAFE_TO_EVICT]: 'false',
    });
    if (took !== 'ok') continue;
    const now = await kube.readPod(opts.namespace, name, opts.signal) as SparePod | null;
    if (!now || now.metadata?.uid !== pod.metadata?.uid || now.status?.podIP !== pod.status?.podIP || !ready(now)) {
      await kube.deletePod(opts.namespace, name, 0).catch(() => undefined);
      continue;
    }
    return { podName: name, ip: now.status!.podIP!, key: runnerSpareKey(opts.poolKey, name).key, pod: now };
  }
  return null;
}

/** Spare creates in flight in this worker, by project and class (single flight). */
const inFlight = new Map<string, Promise<unknown>>();

/**
 * Start a spare for this project and class unless it has `count` untaken
 * spares of this build already, or the instance holds `maxTotal`. One create
 * at a time per project and class in this worker, and creates in flight
 * count against the caps; another worker replica may still overshoot by one.
 * Untaken spares of another build (an older release) are deleted.
 */
export async function ensureSpare(opts: {
  namespace: string;
  projectId: string;
  jobClass: RunnerClass;
  settings: SpareSettings;
  poolKey: string;
  build: string;
  runtime?: RunnerRuntime;
}): Promise<'created' | 'enough' | 'capped' | 'busy'> {
  const slot = `${opts.projectId}/${opts.jobClass}`;
  if (inFlight.has(slot)) return 'busy';
  const run = createSpare(opts, inFlight.size);
  inFlight.set(slot, run);
  try {
    return await run;
  } finally {
    inFlight.delete(slot);
  }
}

async function createSpare(opts: Parameters<typeof ensureSpare>[0], othersInFlight: number): Promise<'created' | 'enough' | 'capped'> {
  const kube = runnerKube();
  const live = (await kube.listPods(opts.namespace, `${SPARE_LABEL}=true`) as SparePod[])
    .filter((pod) => untaken(pod) && !ENDED.has(pod.status?.phase ?? '') && !pod.metadata?.deletionTimestamp);
  const stale = live.filter((pod) => pod.metadata?.labels?.[SPARE_BUILD_LABEL] !== opts.build);
  for (const pod of stale) {
    if (pod.metadata?.name) await kube.deletePod(opts.namespace, pod.metadata.name, 0).catch(() => undefined);
  }
  const current = live.filter((pod) => !stale.includes(pod));
  const project = labelValue(opts.projectId);
  const mine = current.filter((pod) => pod.metadata?.labels?.[RUNNER_LABELS.projectId] === project
    && pod.metadata?.labels?.[RUNNER_LABELS.jobClass] === opts.jobClass);
  if (mine.length >= opts.settings.count) return 'enough';
  if (current.length + othersInFlight >= opts.settings.maxTotal) return 'capped';

  const name = buildK8sName(`eve-spare-${opts.jobClass}`, randomBytes(4).toString('hex'));
  const key = runnerSpareKey(opts.poolKey, name);
  const workspace = runnerWorkspace(opts.jobClass);
  const pod = buildRunnerPod({
    name,
    namespace: opts.namespace,
    image: requiredEnv('EVE_RUNNER_IMAGE'),
    labels: {
      ...runnerClassLabels(opts.jobClass),
      [RUNNER_LABELS.projectId]: project,
      [SPARE_LABEL]: 'true',
      [SPARE_BUILD_LABEL]: opts.build,
    },
    // An idle spare may go when the autoscaler shrinks a node; a taken one may not.
    annotations: { [SAFE_TO_EVICT]: 'true' },
    inboundKeySha256: key.sha256,
    spare: { projectId: opts.projectId, idleSeconds: opts.settings.idleSeconds },
    workspace: workspace.kind === 'emptyDir' ? { kind: 'emptyDir', sizeLimit: workspace.sizeLimit } : { kind: 'emptyDir' },
    runtime: opts.runtime,
    resources: runnerClassResources(opts.jobClass),
    // Taken before its idle exit, a spare leaves its job at least a plain pod's deadline.
    activeDeadlineSeconds: opts.settings.idleSeconds + plainDeadlineSeconds(),
  });
  await kube.createPod(opts.namespace, pod);
  return 'created';
}
