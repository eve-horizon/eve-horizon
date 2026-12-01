import { describe, expect, it } from 'vitest';
import { imagePullMs, podWait, runnerStartupTiming, type PodLike } from './runner-startup.js';

const t = (s: number) => new Date(Date.UTC(2026, 10, 30, 12, 0, 0) + s * 1000).toISOString();
const ms = (s: number) => Date.parse(t(s));

function pod(over: Partial<NonNullable<PodLike['status']>> = {}, created = 1): PodLike {
  return {
    metadata: { name: 'eve-runner-att-1', creationTimestamp: t(created) },
    spec: { nodeName: 'node-a', containers: [{ name: 'runner', resources: { requests: { cpu: '250m', memory: '512Mi' } } }] },
    status: {
      phase: 'Running',
      podIP: '10.0.0.9',
      conditions: [
        { type: 'PodScheduled', status: 'True', lastTransitionTime: t(2) },
        { type: 'PodReadyToStartContainers', status: 'True', lastTransitionTime: t(4) },
        { type: 'Initialized', status: 'True', lastTransitionTime: t(4) },
        { type: 'ContainersReady', status: 'True', lastTransitionTime: t(9) },
        { type: 'Ready', status: 'True', lastTransitionTime: t(9) },
      ],
      containerStatuses: [{ name: 'runner', ready: true, state: { running: { startedAt: t(7) } } }],
      ...over,
    },
  };
}

describe('runner start-up timing', () => {
  it('splits a plain pod start into schedule, volume, init, pull, start, boot, health and submit', () => {
    const timing = runnerStartupTiming({
      backend: 'pod',
      runnerClass: 'job',
      workspace: 'emptyDir',
      marks: { received: ms(0) - 700, dispatch: ms(0) - 200, createRequested: ms(0) + 900, created: ms(1), readySeen: ms(9) + 300, health: ms(9) + 320, submitted: ms(9) + 350 },
      pod: pod(),
      events: [{ reason: 'Pulled', message: 'Successfully pulled image "worker@sha256:x" in 2.5s (2.6s including waiting). Image size: 1 bytes.', involvedObject: { fieldPath: 'spec.containers{runner}' } }],
    });
    expect(timing).toMatchObject({ backend: 'pod', runner_class: 'job', workspace: 'emptyDir', warm: false, node: 'node-a', requested: { cpu: '250m', memory: '512Mi' } });
    expect(timing.ms).toEqual({
      worker: 500, egress: 1100, fallback: null, create: 100, ready: 8400, schedule: 1000, volume: 2000, init: 0, pull: 2500, start: 3000, boot: 2000,
      health: 20, submit: 30, total: 9550,
    });
    expect(timing.at.scheduled).toBe(t(2));
  });

  it('counts a claim whose pod was running before the claim as warm, with no pod start-up of its own', () => {
    const timing = runnerStartupTiming({
      backend: 'sandbox',
      runnerClass: 'chat',
      workspace: 'emptyDir',
      marks: { dispatch: ms(600), createRequested: ms(600) + 40, created: ms(600) + 60, readySeen: ms(600) + 300, health: ms(600) + 310, submitted: ms(600) + 330 },
      pod: pod(),
    });
    expect(timing.warm).toBe(true);
    expect(timing.ms).toMatchObject({ ready: 260, schedule: null, volume: null, start: null, boot: null, pull: 0, total: 330 });
  });

  it('times a cold claim (its pod created after the claim) like a plain pod', () => {
    const timing = runnerStartupTiming({
      backend: 'sandbox', runnerClass: 'job', workspace: 'emptyDir',
      marks: { dispatch: ms(0), createRequested: ms(0) + 500, readySeen: ms(10) },
      pod: pod(),
    });
    expect(timing.warm).toBe(false);
    expect(timing.ms.schedule).toBe(1000);
  });

  it('leaves unknown phases null rather than guessing', () => {
    const timing = runnerStartupTiming({ backend: 'pod', runnerClass: 'heavy', workspace: 'pvc', marks: { dispatch: ms(0) } });
    expect(Object.values(timing.ms).every((v) => v === null)).toBe(true);
    expect(timing.node).toBeNull();
  });
});

describe('image pull duration from events', () => {
  it('reads the kubelet durations, and 0 for an image already present', () => {
    expect(imagePullMs([{ reason: 'Pulled', message: 'Successfully pulled image "a" in 850ms (850ms including waiting)' }])).toBe(850);
    expect(imagePullMs([{ reason: 'Pulled', message: 'Successfully pulled image "a" in 1m2.5s (1m3s including waiting)' }])).toBe(62_500);
    expect(imagePullMs([{ reason: 'Pulled', message: 'Container image "a" already present on machine' }])).toBe(0);
    expect(imagePullMs([{ reason: 'Scheduled', message: 'x' }])).toBeNull();
    expect(imagePullMs(null)).toBeNull();
  });

  it("ignores an init container's pull", () => {
    expect(imagePullMs([
      { reason: 'Pulled', message: 'Successfully pulled image "tc" in 9s', involvedObject: { fieldPath: 'spec.initContainers{tc-python}' } },
      { reason: 'Pulled', message: 'Container image "w" already present on machine', involvedObject: { fieldPath: 'spec.containers{runner}' } },
    ])).toBe(0);
  });
});

describe('why a runner pod is not ready', () => {
  const pending = (status: NonNullable<PodLike['status']>): PodLike => ({ status: { phase: 'Pending', ...status } });

  it('reports a pod waiting for a node, without giving up on it', () => {
    const wait = podWait(pending({ conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message: '0/3 nodes are available: 1 Insufficient cpu.' }] }));
    expect(wait).toEqual({ stage: 'unscheduled', reason: 'not scheduled (Unschedulable: 0/3 nodes are available: 1 Insufficient cpu.)', terminal: false });
  });

  it('gives up at once on a bad image, a refused pull or a config error, but not on a passing pull failure', () => {
    const scheduled = [{ type: 'PodScheduled', status: 'True' }];
    const waiting = (reason: string, message?: string) => podWait(pending({ conditions: scheduled, containerStatuses: [{ name: 'runner', state: { waiting: { reason, message } } }] }));
    expect(waiting('InvalidImageName').terminal).toBe(true);
    expect(waiting('CreateContainerConfigError', 'secret "x" not found').terminal).toBe(true);
    expect(waiting('ImagePullBackOff', 'Back-off pulling image "w": manifest unknown').terminal).toBe(true);
    expect(waiting('ErrImagePull', 'failed to pull: 403 Forbidden').terminal).toBe(true);
    expect(waiting('ErrImagePull', 'i/o timeout').terminal).toBe(false);
    expect(waiting('ContainerCreating').reason).toBe('starting containers');
    expect(waiting('ImagePullBackOff', 'Back-off pulling image "w"').reason).toBe('container runner waiting: ImagePullBackOff (Back-off pulling image "w")');
  });

  it('gives up on a failed init container and on a runner that exited before it was ready', () => {
    const scheduled = [{ type: 'PodScheduled', status: 'True' }];
    expect(podWait(pending({ conditions: scheduled, initContainerStatuses: [{ name: 'tc-python', state: { terminated: { exitCode: 1 } } }] })))
      .toMatchObject({ terminal: true, reason: 'init container tc-python failed (exit 1)' });
    expect(podWait({ status: { phase: 'Failed', containerStatuses: [{ name: 'runner', state: { terminated: { exitCode: 2, reason: 'Error' } } }] } }))
      .toMatchObject({ stage: 'ended', terminal: true, reason: 'pod failed before it was ready: runner exited 2 (Error)' });
  });

  it('is ready only with the Ready condition and an IP', () => {
    expect(podWait(pod()).stage).toBe('ready');
    expect(podWait(pod({ podIP: undefined })).stage).toBe('starting');
    expect(podWait(pod({ conditions: [{ type: 'PodScheduled', status: 'True' }, { type: 'PodReadyToStartContainers', status: 'False' }] })).reason)
      .toBe('setting up the pod sandbox (volumes, network)');
  });
});
