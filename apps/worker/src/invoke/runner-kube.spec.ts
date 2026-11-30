import * as k8s from '@kubernetes/client-node';
import { describe, expect, it } from 'vitest';
import { buildRunnerPod, runnerRuntimeFor } from '@eve/shared';
import { buildRunnerManifests } from './k8s-runner.js';
import { parseDurationMs, serializationLoss } from './runner-kube.js';

/**
 * The client library serializes a pod through its generated model, which
 * drops any field the model does not know. A runner pod must reach the API
 * server exactly as Eve's one builder made it, or a security setting could
 * be lost without a sound.
 */
function roundTrip<T>(value: T, type: string): unknown {
  return JSON.parse(JSON.stringify(k8s.ObjectSerializer.serialize(value, type)));
}

describe('runner pods through the API client', () => {
  it('serializes a fully featured runner pod without losing a field', () => {
    process.env.EVE_RUNNER_IMAGE = 'worker:test';
    const pod = buildRunnerPod({
      name: 'eve-runner-att-1',
      namespace: 'eve-runners',
      image: 'worker:test',
      labels: { 'eve.horizon/runner': 'true' },
      annotations: { 'eve.attempt_id': 'att-1' },
      inboundKeySha256: 'a'.repeat(64),
      workspace: { kind: 'emptyDir', sizeLimit: '10Gi' },
      orgFs: { readOnly: true },
      toolchains: ['python'],
      appClis: [{ name: 'shop', image: 'shop-cli:1' }],
      resources: { requests: { cpu: '250m', memory: '512Mi' }, limits: { cpu: '2', memory: '4Gi' } },
      activeDeadlineSeconds: 7200,
      isolation: {
        serviceAccountName: 'eve-runner',
        automountServiceAccountToken: false,
        nodeSelector: { pool: 'runners' },
        tolerations: [{ key: 'pool', operator: 'Equal', value: 'runners', effect: 'NoSchedule' }],
      },
      runtime: runnerRuntimeFor('gvisor'),
    });
    expect(roundTrip(pod, 'V1Pod')).toEqual(JSON.parse(JSON.stringify(pod)));
  });

  it('serializes an org filesystem pod (claim workspace, pod affinity) without losing a field', () => {
    const pod = buildRunnerPod({
      name: 'eve-runner-att-2', namespace: 'eve', image: 'worker:test',
      workspace: { kind: 'pvc', claimName: 'eve-ws-att-2' },
      orgFs: { readOnly: false, claimName: 'eve-org-fs-org-default' },
      isolation: {
        automountServiceAccountToken: false,
        affinity: { podAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ labelSelector: { matchLabels: { app: 'org-fs' } }, topologyKey: 'kubernetes.io/hostname' }] } },
      } as never,
    });
    expect(roundTrip(pod, 'V1Pod')).toEqual(JSON.parse(JSON.stringify(pod)));
  });

  it('names what the serializer would lose, so such a pod is refused', () => {
    const pod = { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'p' }, spec: { containers: [{ name: 'runner', image: 'w', madeUpField: true }] } };
    expect(serializationLoss(pod, k8s.ObjectSerializer.serialize(pod, 'V1Pod'))).toEqual(['.spec.containers[0].madeUpField']);
    expect(serializationLoss({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toEqual([]);
  });

  it('serializes the workspace claim without losing a field', () => {
    process.env.EVE_RUNNER_IMAGE = 'worker:test';
    const list = JSON.parse(buildRunnerManifests({ jobId: 'j', attemptId: 'a' }, 'eve-runners', 'eve-ws-a', 'eve-runner-a', undefined, undefined, { workspace: 'pvc', workspaceSize: '5Gi' }));
    const pvc = list.items.find((o: { kind: string }) => o.kind === 'PersistentVolumeClaim');
    expect(roundTrip(pvc, 'V1PersistentVolumeClaim')).toEqual(pvc);
  });

  it('reads the duration settings it uses', () => {
    expect(parseDurationMs('250ms', 'X')).toBe(250);
    expect(parseDurationMs('10s', 'X')).toBe(10_000);
    expect(parseDurationMs('4m', 'X')).toBe(240_000);
    expect(() => parseDurationMs('4 minutes', 'X')).toThrow(/Invalid X/);
  });
});
