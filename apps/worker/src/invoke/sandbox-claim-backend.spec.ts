import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setRunnerKube } from './runner-kube.js';
import { SandboxClaimUnavailable, createSandboxClaimBackend } from './sandbox-claim-backend.js';
import { FakeRunnerKube, readyStatus } from './__tests__/fake-runner-kube.js';

/**
 * A claimed pod's liveness. The claim reports its sandbox's name and pod IPs;
 * the pod itself is found by the attempt label the claim puts on it, at the
 * claim's IP, so a pod named apart from its sandbox (agent-sandbox records
 * that in the Sandbox's agents.x-k8s.io/pod-name annotation) is never taken
 * for ended while it runs.
 */
const k = { podName: 'eve-runner-chat-x1-p9', labelled: true, listsBeforeLabel: 0, lists: 0 };
let kube: FakeRunnerKube;

/** The fake's pod list, which hands over the claimed pod once the claim has labelled it. */
class LabellingKube extends FakeRunnerKube {
  override async listPods(namespace: string, labelSelector: string, signal?: AbortSignal) {
    k.lists += 1;
    if (!k.labelled || k.lists <= k.listsBeforeLabel) return [];
    return super.listPods(namespace, labelSelector, signal);
  }
}

function claimed(name: string) {
  kube.claimedPod = { metadata: { name, labels: { 'eve.horizon/attempt-id': 'att-1' } }, status: { ...readyStatus('10.1.0.7'), podIPs: [{ ip: '10.1.0.7' }] } };
}

beforeEach(() => {
  k.podName = 'eve-runner-chat-x1-p9'; k.labelled = true; k.listsBeforeLabel = 0; k.lists = 0;
  kube = new LabellingKube();
  claimed(k.podName);
  setRunnerKube(kube);
  vi.stubEnv('EVE_SANDBOX_CLAIM_TIMEOUT', '50ms');
  vi.stubEnv('EVE_SANDBOX_CLAIM_POLL_MS', '5');
});
afterEach(() => { vi.unstubAllEnvs(); setRunnerKube(null); });

const backend = () => createSandboxClaimBackend({
  namespace: 'eve-runners',
  jobClass: 'chat',
  submit: { job_id: 'shop-1', attempt_id: 'att-1', project_id: 'proj_shop' },
  timeoutSeconds: 1200,
});

describe('a claimed runner pod', () => {
  it('is the pod the claim labelled at its IP, not one named after the sandbox', async () => {
    const claim = backend();
    const pod = await claim.start();
    expect(pod).toMatchObject({ ip: '10.1.0.7', podName: 'eve-runner-chat-x1-p9', namespace: 'eve-runners', startup: { backend: 'sandbox' } });
    expect(await claim.podEnded()).toBe(false);
    kube.phase = 'Succeeded';
    expect(await claim.podEnded()).toBe(true);
  });

  it('is still found when it shares its sandbox name', async () => {
    claimed('eve-runner-chat-x1');
    const claim = backend();
    expect((await claim.start()).podName).toBe('eve-runner-chat-x1');
    expect(await claim.podEnded()).toBe(false);
  });

  it('waits for the claim to label the pod before it is used', async () => {
    k.listsBeforeLabel = 2;
    const claim = backend();
    expect((await claim.start()).podName).toBe('eve-runner-chat-x1-p9');
    expect(k.lists).toBeGreaterThan(2);
  });

  it('is unavailable (the dispatcher falls back) when no pod carries the label in time', async () => {
    k.labelled = false;
    await expect(backend().start()).rejects.toBeInstanceOf(SandboxClaimUnavailable);
  });
});
