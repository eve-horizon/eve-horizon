/**
 * Runner pod start-up: where the time goes between the worker starting a
 * runner and the runner accepting the job, and why a pod that never becomes
 * ready did not.
 *
 * The worker keeps its own marks (millisecond clock) for the steps it takes,
 * and reads the rest from the pod: its conditions' transition times and the
 * runner container's start time (whole seconds, from the kubelet), and the
 * image pull duration from the pod's `Pulled` event when it can read events.
 * The result goes in the attempt's `runtime_meta.pod_timing` and, through
 * the receipt, into `eve job diagnose`.
 */

import type { RunnerClass } from './runner-sandbox.js';

/** The parts of a Kubernetes pod (v1) the start-up readers use. */
export interface PodLike {
  metadata?: { name?: string; namespace?: string; creationTimestamp?: string | Date | null };
  spec?: {
    nodeName?: string | null;
    containers?: Array<{ name?: string; env?: Array<{ name?: string; value?: string }>; resources?: { requests?: Record<string, string> } }>;
  };
  status?: {
    phase?: string;
    podIP?: string;
    podIPs?: Array<{ ip?: string }>;
    conditions?: Array<{ type: string; status: string; reason?: string; message?: string; lastTransitionTime?: string | Date | null }>;
    containerStatuses?: ContainerStatusLike[];
    initContainerStatuses?: ContainerStatusLike[];
  };
}

export interface ContainerStatusLike {
  name: string;
  ready?: boolean;
  state?: {
    waiting?: { reason?: string; message?: string };
    running?: { startedAt?: string | Date | null };
    terminated?: { exitCode?: number; reason?: string; message?: string };
  };
}

/** The parts of a Kubernetes event (core v1) the start-up readers use. */
export interface PodEventLike {
  reason?: string;
  message?: string;
  involvedObject?: { fieldPath?: string };
}

/** The worker's own marks, in epoch milliseconds. */
export interface RunnerStartupMarks {
  /** The worker received the job, before preparing it (secrets, token, context). */
  received?: number;
  /** The worker began dispatching (before the egress policies). */
  dispatch: number;
  /** The create request (pod or claim) was sent. */
  createRequested?: number;
  /** The API accepted the create. */
  created?: number;
  /** The worker saw the pod Ready (a claim: the claim Ready with its labelled pod). */
  readySeen?: number;
  /** The runner's /health answered. */
  health?: number;
  /** The runner accepted the submit. */
  submitted?: number;
}

export interface RunnerStartupTiming {
  backend: 'pod' | 'sandbox' | 'spare';
  runner_class: RunnerClass;
  workspace: 'emptyDir' | 'pvc';
  /** A claimed pod that was running before the claim (a warm pool hit). */
  warm: boolean | null;
  node: string | null;
  requested: { cpu: string | null; memory: string | null };
  /** Why the claim path was left for a plain pod, when it was. */
  fallback?: string;
  /** ISO times: the worker's marks (ms) and the pod's own (whole seconds). */
  at: Record<string, string>;
  /**
   * Phases in milliseconds; null where unknown. The pod's own phases rest on
   * whole-second times, so each is accurate to about a second.
   */
  ms: {
    /** Received to dispatch begun: the worker's preparation (secrets, token, context). */
    worker: number | null;
    /** Dispatch begun to create sent: egress policies and backend choice (less any claim given up). */
    egress: number | null;
    /** A claim given up for a plain pod: its time, between egress and create. */
    fallback: number | null;
    /** Create sent to accepted. */
    create: number | null;
    /** Create sent to Ready seen: the whole wait for the pod (or claim). */
    ready: number | null;
    /** Pod created to scheduled on a node. */
    schedule: number | null;
    /** Scheduled to sandbox ready: volumes attached, network and runtime set up. */
    volume: number | null;
    /** Sandbox ready to init containers done (toolchains, app CLIs). */
    init: number | null;
    /** The runner image pull (0 when it was already on the node). */
    pull: number | null;
    /** Init done to the runner container started (includes the pull). */
    start: number | null;
    /** Runner container started to Ready: the runner's own boot and probe. */
    boot: number | null;
    /** Ready seen to /health answered. */
    health: number | null;
    /** /health answered to submit accepted. */
    submit: number | null;
    /** Dispatch begun to submit accepted. */
    total: number | null;
  };
}

function epoch(value: string | Date | null | undefined): number | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function span(from: number | null | undefined, to: number | null | undefined): number | null {
  if (from == null || to == null) return null;
  return Math.max(0, Math.round(to - from));
}

function condition(pod: PodLike, type: string) {
  return pod.status?.conditions?.find((c) => c.type === type);
}

function conditionTime(pod: PodLike, type: string): number | null {
  const c = condition(pod, type);
  return c?.status === 'True' ? epoch(c.lastTransitionTime) : null;
}

export const RUNNER_CONTAINER_NAME = 'runner';

function runnerStatus(pod: PodLike): ContainerStatusLike | undefined {
  const statuses = pod.status?.containerStatuses ?? [];
  return statuses.find((s) => s.name === RUNNER_CONTAINER_NAME) ?? statuses[0];
}

/**
 * The runner image pull, from the kubelet's events: `Successfully pulled
 * image "..." in 1.234s (1.234s including waiting)` gives its duration,
 * `Container image "..." already present on machine` gives 0. Null when no
 * event names the runner container.
 */
export function imagePullMs(events: PodEventLike[] | null | undefined, container = RUNNER_CONTAINER_NAME): number | null {
  if (!events) return null;
  const mine = events.filter((e) => !e.involvedObject?.fieldPath || e.involvedObject.fieldPath === `spec.containers{${container}}`);
  for (const event of mine) {
    if (event.reason !== 'Pulled') continue;
    if (/already present on machine/i.test(event.message ?? '')) return 0;
    const took = /\bin ((?:\d+h)?(?:\d+m)?[\d.]+(?:ms|s))/.exec(event.message ?? '');
    if (took) return durationMs(took[1]);
  }
  return null;
}

/** A Go duration as the kubelet prints it (`850ms`, `1.5s`, `1m2.5s`, `1h2m3s`). */
function durationMs(text: string): number | null {
  if (/^[\d.]+ms$/.test(text)) return Math.round(parseFloat(text));
  const m = /^(?:(\d+)h)?(?:(\d+)m)?([\d.]+)s$/.exec(text);
  if (!m) return null;
  return Math.round(((Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 + parseFloat(m[3])) * 1000);
}

/** Start-up timing for an attempt, from the worker's marks and the pod as it was when Ready. */
export function runnerStartupTiming(input: {
  backend: 'pod' | 'sandbox' | 'spare';
  runnerClass: RunnerClass;
  workspace: 'emptyDir' | 'pvc';
  marks: RunnerStartupMarks;
  pod?: PodLike | null;
  events?: PodEventLike[] | null;
  fallback?: string;
  fallbackMs?: number;
}): RunnerStartupTiming {
  const { marks, pod } = input;
  const podCreated = epoch(pod?.metadata?.creationTimestamp);
  // A claimed pod created a second or more before the claim was a warm pool hit.
  const preStarted = input.backend === 'sandbox' || input.backend === 'spare';
  const warm = preStarted && podCreated != null && marks.createRequested != null
    ? podCreated < marks.createRequested - 1000
    : preStarted ? null : false;
  // A warm pod's own start-up happened before this job and is not its cost.
  const own = pod && !warm ? pod : null;
  const scheduled = own ? conditionTime(own, 'PodScheduled') : null;
  const sandboxReady = own ? conditionTime(own, 'PodReadyToStartContainers') : null;
  const initialized = own ? conditionTime(own, 'Initialized') : null;
  const started = own ? epoch(runnerStatus(own)?.state?.running?.startedAt) : null;
  const ready = own ? conditionTime(own, 'Ready') : null;
  const requests = pod?.spec?.containers?.find((c) => c.name === RUNNER_CONTAINER_NAME)?.resources?.requests
    ?? pod?.spec?.containers?.[0]?.resources?.requests;

  const at: Record<string, string> = {};
  const put = (key: string, ms: number | null | undefined) => { if (ms != null) at[key] = new Date(ms).toISOString(); };
  put('received', marks.received);
  put('dispatch', marks.dispatch);
  put('create_requested', marks.createRequested);
  put('created', marks.created);
  put('pod_created', podCreated);
  put('scheduled', scheduled);
  put('sandbox_ready', sandboxReady);
  put('initialized', initialized);
  put('container_started', started);
  put('pod_ready', ready);
  put('ready_seen', marks.readySeen);
  put('health', marks.health);
  put('submitted', marks.submitted);

  return {
    backend: input.backend,
    runner_class: input.runnerClass,
    workspace: input.workspace,
    warm,
    node: pod?.spec?.nodeName ?? null,
    requested: { cpu: requests?.cpu ?? null, memory: requests?.memory ?? null },
    ...(input.fallback ? { fallback: input.fallback } : {}),
    at,
    ms: {
      worker: span(marks.received, marks.dispatch),
      egress: span(marks.dispatch, marks.createRequested == null ? null : marks.createRequested - (input.fallbackMs ?? 0)),
      fallback: input.fallbackMs ?? null,
      create: span(marks.createRequested, marks.created),
      ready: span(marks.createRequested, marks.readySeen),
      schedule: span(own ? podCreated : null, scheduled),
      volume: span(scheduled, sandboxReady),
      init: span(sandboxReady ?? scheduled, initialized),
      pull: own ? imagePullMs(input.events) : warm ? 0 : null,
      start: span(initialized, started),
      boot: span(started, ready),
      health: span(marks.readySeen, marks.health),
      submit: span(marks.health, marks.submitted),
      total: span(marks.dispatch, marks.submitted),
    },
  };
}

/** Container waiting reasons a pod does not recover from. */
const TERMINAL_WAITING = new Set(['InvalidImageName', 'ErrImageNeverPull', 'CreateContainerConfigError']);
/** Pull failures that will not pass with a retry (the kubelet's message from the registry). */
const PERMANENT_PULL = /not found|manifest unknown|unauthorized|denied|forbidden|no such host/i;

export interface PodWait {
  /** Where the pod is: not yet scheduled, starting, or ready. */
  stage: 'unscheduled' | 'starting' | 'ready' | 'ended';
  /** Why it is not ready yet, for the job's error and the log; empty when ready. */
  reason: string;
  /** The pod will never become ready: fail the attempt now. */
  terminal: boolean;
}

/**
 * Why a runner pod is not ready yet, read from its status, and whether it
 * ever will be. A pod waiting for a node (Unschedulable, while the cluster
 * autoscaler may add one) or pulling is not terminal: the ready timeout ends
 * that wait, with this reason. A bad image name, a missing or refused image,
 * a config error or a runner that has already exited is.
 */
export function podWait(pod: PodLike): PodWait {
  const phase = pod.status?.phase;
  const ready = condition(pod, 'Ready')?.status === 'True' && Boolean(pod.status?.podIP);
  if (ready) return { stage: 'ready', reason: '', terminal: false };
  if (phase === 'Failed' || phase === 'Succeeded') {
    const runner = runnerStatus(pod)?.state?.terminated;
    const detail = runner ? `: runner exited ${runner.exitCode ?? '?'}${runner.reason ? ` (${runner.reason})` : ''}${runner.message ? ` ${runner.message}` : ''}` : '';
    return { stage: 'ended', reason: `pod ${phase.toLowerCase()} before it was ready${detail}`, terminal: true };
  }

  const scheduled = condition(pod, 'PodScheduled');
  if (scheduled?.status !== 'True') {
    const why = scheduled?.reason ? `${scheduled.reason}${scheduled.message ? `: ${scheduled.message}` : ''}` : 'waiting to be scheduled';
    return { stage: 'unscheduled', reason: `not scheduled (${why})`, terminal: false };
  }

  for (const [kind, statuses] of [['init container', pod.status?.initContainerStatuses], ['container', pod.status?.containerStatuses]] as const) {
    for (const status of statuses ?? []) {
      const waiting = status.state?.waiting;
      const terminated = status.state?.terminated;
      if (kind === 'init container' && terminated && terminated.exitCode !== 0) {
        return { stage: 'starting', reason: `${kind} ${status.name} failed (exit ${terminated.exitCode})${terminated.message ? `: ${terminated.message}` : ''}`, terminal: true };
      }
      if (kind === 'container' && terminated) {
        return { stage: 'starting', reason: `${kind} ${status.name} exited ${terminated.exitCode ?? '?'}${terminated.reason ? ` (${terminated.reason})` : ''} before it was ready`, terminal: true };
      }
      if (!waiting?.reason || waiting.reason === 'PodInitializing' || waiting.reason === 'ContainerCreating') continue;
      const reason = `${kind} ${status.name} waiting: ${waiting.reason}${waiting.message ? ` (${waiting.message})` : ''}`;
      const pullFailed = waiting.reason === 'ErrImagePull' || waiting.reason === 'ImagePullBackOff';
      const terminal = TERMINAL_WAITING.has(waiting.reason)
        || waiting.reason === 'CrashLoopBackOff'
        || (pullFailed && PERMANENT_PULL.test(waiting.message ?? ''));
      return { stage: 'starting', reason, terminal };
    }
  }

  if (condition(pod, 'PodReadyToStartContainers')?.status === 'False') {
    return { stage: 'starting', reason: 'setting up the pod sandbox (volumes, network)', terminal: false };
  }
  const running = runnerStatus(pod)?.state?.running;
  return { stage: 'starting', reason: running ? 'runner started, waiting for its readiness probe' : 'starting containers', terminal: false };
}
