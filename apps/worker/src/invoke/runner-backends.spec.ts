import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PodWait, RunnerStartupTiming } from '@eve/shared';
import { dispatchToRunnerPod } from './runner-dispatch.js';
import { setRunnerKube } from './runner-kube.js';
import { resetSandboxDiscovery } from './sandbox-claim-backend.js';
import { FakeRunnerKube, pendingStatus, readyStatus } from './__tests__/fake-runner-kube.js';

/**
 * Where a runner pod comes from. With the agent-sandbox CRDs present (and the
 * class's warm pool rendered), the worker claims one through a SandboxClaim
 * in the runner namespace and reaches it at status.sandbox.podIPs; a claim
 * not Ready within EVE_SANDBOX_CLAIM_TIMEOUT, or failed, is deleted and the
 * identical pod is created directly. Without the CRDs the pod is created
 * directly. A job that mounts the org filesystem runs as a plain pod in the
 * platform namespace, where the org filesystem claim lives. Every call goes
 * to the API server directly (runner-kube.ts).
 */

// egress.default_deny: the project's runner policies come before any claim or pod.
const egress = vi.hoisted(() => ({ refusal: undefined as string | undefined, calls: 0, strict: false }));
vi.mock('../network/runner-egress.js', () => ({
  ensureRunnerEgress: vi.fn(async () => { egress.calls += 1; kube.calls.push(['ensure-runner-egress']); return egress.refusal; }),
  runnerEgressIsStrict: vi.fn(async () => egress.strict),
}));

const submit = { kind: 'agent' as const, job_id: 'shop-1', attempt_id: 'att-1', project_id: 'proj_shop', job_token: 't', api_url: 'http://api.test' };
const POOL_KEY = 'pool-key-for-test';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
let kube: FakeRunnerKube;
let submittedTo: string[] = [];
let submittedKeys: string[] = [];

function claimedPod(poolHash = sha256(POOL_KEY)) {
  return {
    metadata: { name: 'eve-runner-chat-x1', labels: { 'eve.horizon/attempt-id': 'att-1' }, creationTimestamp: new Date(Date.now() - 600_000).toISOString() },
    spec: { containers: [{ name: 'runner', env: [{ name: 'EVE_RUNNER_POOL_KEY_SHA256', value: poolHash }] }] },
    status: readyStatus('10.1.0.7'),
  };
}

beforeEach(() => {
  kube = new FakeRunnerKube();
  kube.pools = { 'eve-runner-chat': 3, 'eve-runner-job': 3, 'eve-runner-heavy': 0 };
  kube.claimedPod = claimedPod();
  setRunnerKube(kube);
  egress.refusal = undefined;
  egress.strict = false;
  submittedTo = [];
  submittedKeys = [];
  resetSandboxDiscovery();
  vi.stubEnv('EVE_RUNNER_POOL_KEY', POOL_KEY);
  vi.stubEnv('EVE_RUNNER_IMAGE', 'worker:test');
  vi.stubEnv('EVE_RUNNER_NAMESPACE', 'eve-runners');
  vi.stubEnv('EVE_K8S_NAMESPACE', 'eve');
  vi.stubEnv('EVE_K8S_RUNNER_POLL_MS', '1');
  vi.stubEnv('EVE_K8S_POD_POLL_MS', '1');
  vi.stubEnv('EVE_SANDBOX_CLAIM_TIMEOUT', '30ms');
  vi.stubEnv('EVE_SANDBOX_CLAIM_POLL_MS', '5');
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
    if (url.endsWith('/health')) return new Response('{}', { status: 200 });
    if (url.endsWith('/runner/submit')) {
      submittedTo.push(url);
      submittedKeys.push(init?.headers?.['x-eve-runner-key'] ?? '');
      kube.phase = 'Succeeded';
      return new Response('{"accepted":true}', { status: 202 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); setRunnerKube(null); });

function run(pod: Record<string, unknown> = {}, hooks: { waits?: PodWait[]; timings?: RunnerStartupTiming[] } = {}) {
  return dispatchToRunnerPod(submit, {
    pod: { jobClass: 'chat', timeoutSeconds: 1200, runtimeClass: 'gvisor', ...pod },
    readResult: async () => (submittedTo.length > 0 ? { success: true, exit_code: 0 } : null),
    onWaiting: async (wait) => { hooks.waits?.push(wait); },
    onStartupTiming: async (timing) => { hooks.timings?.push(timing); },
  });
}

const claimsCreated = () => kube.created.filter((o) => o.kind === 'SandboxClaim');
const podsCreated = () => kube.created.filter((o) => o.kind === 'Pod');

describe('runner pod backends', () => {
  it('fails the job before any claim or pod when the egress hook refuses it', async () => {
    egress.refusal = 'egress allow lists need a provider (EVE_EGRESS_FQDN_PROVIDER) (rule egress.allow_hosts)';
    const outcome = await run();
    expect(outcome.success).toBe(false);
    expect(outcome.error).toContain('egress allow lists need a provider (EVE_EGRESS_FQDN_PROVIDER)');
    expect(claimsCreated()).toEqual([]);
    expect(podsCreated()).toEqual([]);
    expect(submittedTo).toEqual([]);
  });

  it('claims a sandbox when the CRDs are present, reaches it at its pod IP, and deletes the claim', async () => {
    const timings: RunnerStartupTiming[] = [];
    const outcome = await run({}, { timings });
    expect(outcome.success).toBe(true);
    expect(claimsCreated()).toEqual([expect.objectContaining({
      metadata: expect.objectContaining({ namespace: 'eve-runners' }),
      spec: expect.objectContaining({ warmPoolRef: { name: 'eve-runner-chat' } }),
    })]);
    expect(podsCreated()).toEqual([]);
    expect(submittedTo).toEqual(['http://10.1.0.7:4749/runner/submit']);
    expect(kube.deleted('sandboxclaims')).toHaveLength(1);
    // A pod warmed long before the claim is a warm hit; its own start-up is not this job's.
    expect(timings).toEqual([expect.objectContaining({ backend: 'sandbox', runner_class: 'chat', workspace: 'emptyDir', warm: true })]);
    expect(timings[0].ms.total).toEqual(expect.any(Number));
    expect(kube.calls.some((c) => c[0] === 'list Event')).toBe(false);
  });

  it('deletes a claim that is not Ready in time and creates the identical pod directly', async () => {
    kube.claim = 'pending';
    const timings: RunnerStartupTiming[] = [];
    const outcome = await run({}, { timings });
    expect(outcome.success).toBe(true);
    expect(kube.deleted('sandboxclaims').length).toBeGreaterThanOrEqual(1);
    const [pod] = podsCreated();
    expect(pod.metadata.namespace).toBe('eve-runners');
    expect(pod.metadata.labels).toMatchObject({ 'eve.horizon/project-id': 'proj_shop', 'eve.horizon/attempt-id': 'att-1', 'eve.horizon/job-class': 'chat', 'eve.horizon/runner': 'true' });
    expect(pod.spec.runtimeClassName).toBe('gvisor');
    expect(pod.spec.nodeSelector).toMatchObject({ 'sandbox.gke.io/runtime': 'gvisor' });
    expect(pod.spec.volumes).toContainEqual(expect.objectContaining({ name: 'workspace', emptyDir: expect.any(Object) }));
    expect(pod.metadata.annotations['cluster-autoscaler.kubernetes.io/safe-to-evict']).toBe('false');
    expect(submittedTo).toEqual(['http://10.2.0.9:4749/runner/submit']);
    expect(timings[0]).toMatchObject({ backend: 'pod', warm: false, fallback: expect.stringContaining('was not Ready') });
  });

  it('gives up a claimed pod that does not answer (its node going away) and creates a fresh pod', async () => {
    vi.stubEnv('EVE_SANDBOX_CLAIM_HEALTH_TIMEOUT_MS', '40');
    const answered = vi.fn(async (url: string) => {
      if (url.startsWith('http://10.1.0.7')) throw new TypeError('fetch failed');
      if (url.endsWith('/health')) return new Response('{}', { status: 200 });
      submittedTo.push(url);
      kube.phase = 'Succeeded';
      return new Response('{"accepted":true}', { status: 202 });
    });
    vi.stubGlobal('fetch', answered);
    const timings: RunnerStartupTiming[] = [];
    const outcome = await run({}, { timings });
    expect(outcome.success).toBe(true);
    expect(kube.deleted('sandboxclaims').length).toBeGreaterThanOrEqual(1);
    expect(podsCreated()).toHaveLength(1);
    expect(submittedTo).toEqual(['http://10.2.0.9:4749/runner/submit']);
    expect(timings[0]).toMatchObject({ backend: 'pod', fallback: expect.stringContaining('did not answer /health') });
  });

  it('keeps a cold claim the controller has taken up past the claim timeout, rather than boot a second pod', async () => {
    kube.claim = 'progressing';
    kube.claimReadyAfterReads = 12; // about 60 ms at the 5 ms poll, past the 30 ms claim timeout
    const timings: RunnerStartupTiming[] = [];
    const outcome = await run({}, { timings });
    expect(outcome.success).toBe(true);
    expect(podsCreated()).toEqual([]);
    expect(submittedTo).toEqual(['http://10.1.0.7:4749/runner/submit']);
    expect(timings[0]).toMatchObject({ backend: 'sandbox', ms: { fallback: null } });
  });

  it('fails a cold claim whose pod cannot start with that pod\'s reason, and starts no second pod', async () => {
    kube.claim = 'progressing';
    kube.claimReadyAfterReads = 1_000;
    vi.stubEnv('EVE_K8S_POD_READY_TIMEOUT', '100ms');
    // The cold sandbox's pod, named after it: no node has room.
    kube.created.push({ kind: 'Pod', metadata: { name: 'eve-runner-cold', namespace: 'eve-runners' } });
    kube.podStatus = () => pendingStatus();
    const waits: PodWait[] = [];
    const outcome = await run({}, { waits });
    expect(outcome.success).toBe(false);
    expect(outcome.error).toMatch(/^runner_pod_not_ready: runner pod eve-runner-cold was not ready within 0s: not scheduled \(Unschedulable: /);
    expect(podsCreated()).toEqual([{ kind: 'Pod', metadata: { name: 'eve-runner-cold', namespace: 'eve-runners' } }]);
    expect(waits.map((w) => w.stage)).toContain('unscheduled');
    expect(kube.deleted('sandboxclaims')).toHaveLength(1);
  });

  it('times a claim given up for a plain pod apart from the egress check', async () => {
    kube.claim = 'pending';
    const timings: RunnerStartupTiming[] = [];
    expect((await run({}, { timings })).success).toBe(true);
    expect(timings[0].ms.fallback).toBeGreaterThanOrEqual(30);
    expect(timings[0].ms.egress).toBeLessThan(timings[0].ms.fallback!);
  });

  it('deletes a failed claim at once and falls back', async () => {
    kube.claim = 'failed';
    const outcome = await run();
    expect(outcome.success).toBe(true);
    expect(kube.deleted('sandboxclaims').length).toBeGreaterThanOrEqual(1);
    expect(podsCreated()).toHaveLength(1);
  });

  it("creates the pod directly when the class's warm pool is sized 0, rather than wait on a cold claim", async () => {
    kube.pools['eve-runner-chat'] = 0;
    const outcome = await run();
    expect(outcome.success).toBe(true);
    expect(claimsCreated()).toEqual([]);
    expect(podsCreated()).toHaveLength(1);
  });

  it('creates the pod directly for a strict job, with its project label from the start, and claims no warm pod', async () => {
    const outcome = await dispatchToRunnerPod({ ...submit, self_check: 'enforce' }, {
      pod: { jobClass: 'chat', timeoutSeconds: 1200, runtimeClass: 'gvisor' },
      readResult: async () => (submittedTo.length > 0 ? { success: true, exit_code: 0 } : null),
    });
    expect(outcome.success).toBe(true);
    expect(claimsCreated()).toEqual([]);
    expect(podsCreated()).toEqual([expect.objectContaining({
      metadata: expect.objectContaining({ labels: expect.objectContaining({ 'eve.horizon/project-id': 'proj_shop' }) }),
    })]);
  });

  it("creates the pod directly when the project's runner egress is strict, even with the runner mode on audit", async () => {
    egress.strict = true;
    const outcome = await dispatchToRunnerPod({ ...submit, self_check: 'audit' }, {
      pod: { jobClass: 'chat', timeoutSeconds: 1200, runtimeClass: 'gvisor' },
      readResult: async () => (submittedTo.length > 0 ? { success: true, exit_code: 0 } : null),
    });
    expect(outcome.success).toBe(true);
    expect(claimsCreated()).toEqual([]);
    expect(podsCreated()).toHaveLength(1);
  });

  it.each(['audit', 'off'] as const)('still claims a warm pod for a job under %s', async (mode) => {
    const outcome = await dispatchToRunnerPod({ ...submit, self_check: mode }, {
      pod: { jobClass: 'chat', timeoutSeconds: 1200, runtimeClass: 'gvisor' },
      readResult: async () => (submittedTo.length > 0 ? { success: true, exit_code: 0 } : null),
    });
    expect(outcome.success).toBe(true);
    expect(claimsCreated()).toHaveLength(1);
    expect(podsCreated()).toEqual([]);
  });

  it('fails with the missing runner namespace and the install step it needs', async () => {
    for (const crds of [true, false]) {
      kube.namespaces.delete('eve-runners'); kube.crds = crds; kube.pools = {}; kube.created = [];
      resetSandboxDiscovery();
      const outcome = await run();
      expect(outcome.success).toBe(false);
      expect(outcome.error).toMatch(/runner namespace eve-runners does not exist/i);
      expect(outcome.error).toMatch(/runner-namespace\.yaml/);
      expect(podsCreated()).toEqual([]);
    }
  });

  it("submits to a claimed pod with the worker's pool key, and to a plain pod with that pod's own key", async () => {
    expect((await run()).success).toBe(true);
    expect(submittedKeys).toEqual([POOL_KEY]);

    kube.created = []; submittedTo = []; submittedKeys = []; kube.phase = 'Running';
    kube.crds = false;
    resetSandboxDiscovery();
    expect((await run()).success).toBe(true);
    const env = podsCreated()[0].spec.containers[0].env as Array<{ name: string; value: string }>;
    expect(submittedKeys[0]).not.toBe(POOL_KEY);
    expect(sha256(submittedKeys[0])).toBe(env.find((e) => e.name === 'EVE_RUNNER_INBOUND_KEY_SHA256')!.value);
    expect(env.map((e) => e.name)).not.toContain('EVE_RUNNER_POOL_KEY_SHA256');
  });

  it('drops a claimed pod from a template with another pool key, and creates the pod directly', async () => {
    kube.claimedPod = claimedPod(sha256('an-older-pool-key'));
    expect((await run()).success).toBe(true);
    expect(kube.deleted('sandboxclaims').length).toBeGreaterThanOrEqual(1);
    expect(podsCreated()).toHaveLength(1);
    expect(submittedKeys).not.toContain(POOL_KEY);
  });

  it('claims nothing when the worker holds no key to derive the pool key from', async () => {
    vi.stubEnv('EVE_RUNNER_POOL_KEY', '');
    vi.stubEnv('EVE_INTERNAL_CORE_KEY', '');
    vi.stubEnv('EVE_INTERNAL_API_KEY', '');
    expect((await run()).success).toBe(true);
    expect(claimsCreated()).toEqual([]);
    expect(podsCreated()).toHaveLength(1);
  });

  it('does not remember a failed discovery read: the next job claims once the API answers', async () => {
    let fail = true;
    kube.groupVersionServed = async () => { if (fail) throw new Error('etcdserver: request timed out'); return true; };
    expect((await run()).success).toBe(true);
    expect(claimsCreated()).toEqual([]);
    expect(podsCreated()).toHaveLength(1);

    fail = false; submittedTo = []; kube.phase = 'Running';
    expect((await run()).success).toBe(true);
    expect(claimsCreated()).toHaveLength(1);
  });

  it('creates the pod directly without the CRDs', async () => {
    kube.crds = false;
    const outcome = await run();
    expect(outcome.success).toBe(true);
    expect(claimsCreated()).toEqual([]);
    expect(podsCreated()[0].metadata.namespace).toBe('eve-runners');
  });

  it('runs a job that mounts the org filesystem as a plain pod in the platform namespace', async () => {
    const outcome = await run({ orgFs: { readOnly: true } });
    expect(outcome.success).toBe(true);
    expect(claimsCreated()).toEqual([]);
    const [pod] = podsCreated();
    expect(pod.metadata.namespace).toBe('eve');
    expect(pod.spec.containers[0].volumeMounts).toContainEqual({ name: 'org-fs', mountPath: '/org', readOnly: true });
  });

  it('brings the project runner egress policies in line before it claims or creates a pod, on every path', async () => {
    const firstWrite = () => kube.calls.findIndex((c) => c[0].startsWith('create'));
    const fresh = () => {
      kube = new FakeRunnerKube();
      kube.pools = { 'eve-runner-chat': 3 };
      kube.claimedPod = claimedPod();
      setRunnerKube(kube);
      submittedTo = [];
      resetSandboxDiscovery();
    };
    for (const setup of [() => {}, () => { kube.claim = 'pending'; }, () => { kube.crds = false; }]) {
      fresh();
      setup();
      expect((await run()).success).toBe(true);
      expect(kube.calls[0]).toEqual(['ensure-runner-egress']);
      expect(firstWrite()).toBeGreaterThan(0);
    }
    fresh();
    expect((await run({ orgFs: { readOnly: true } })).success).toBe(true);
    expect(kube.calls[0]).toEqual(['ensure-runner-egress']);
  });
});

describe('runner workspaces', () => {
  it('gives a heavy job an emptyDir capped at EVE_K8S_WORKSPACE_SIZE, and no disk to wait for', async () => {
    vi.stubEnv('EVE_K8S_WORKSPACE_SIZE', '5Gi');
    expect((await run({ jobClass: 'heavy', resources: { requests: { cpu: '1' } } })).success).toBe(true);
    const [pod] = podsCreated();
    expect(pod.spec.volumes).toContainEqual({ name: 'workspace', emptyDir: { sizeLimit: '5Gi' } });
    expect(kube.created.filter((o) => o.kind === 'PersistentVolumeClaim')).toEqual([]);
  });

  it('gives heavy a claim per attempt only with EVE_K8S_RUNNER_WORKSPACE=pvc, and deletes it after', async () => {
    vi.stubEnv('EVE_K8S_RUNNER_WORKSPACE', 'pvc');
    vi.stubEnv('EVE_K8S_WORKSPACE_SIZE', '5Gi');
    const timings: RunnerStartupTiming[] = [];
    expect((await run({ jobClass: 'heavy', toolchains: [] , resources: { requests: { cpu: '1' } } }, { timings })).success).toBe(true);
    const [pvc] = kube.created.filter((o) => o.kind === 'PersistentVolumeClaim');
    expect(pvc.spec.resources.requests.storage).toBe('5Gi');
    expect(kube.deleted('PersistentVolumeClaim')).toHaveLength(1);
    expect(timings[0]).toMatchObject({ runner_class: 'heavy', workspace: 'pvc' });
  });

  it('gives a job-class pod small requests, a share of node disk, and the limits a default job always had', async () => {
    kube.crds = false;
    expect((await run({ jobClass: 'job' })).success).toBe(true);
    expect(podsCreated()[0].spec.containers[0].resources).toEqual({
      requests: { cpu: '250m', memory: '1Gi', 'ephemeral-storage': '1Gi' },
      limits: { cpu: '2000m', memory: '4Gi' },
    });
  });
});

describe('a runner pod that is slow or cannot start', () => {
  beforeEach(() => { kube.crds = false; });

  it('records each new reason it is not ready, and its start-up once it is', async () => {
    const waits: PodWait[] = [];
    const timings: RunnerStartupTiming[] = [];
    kube.podStatus = (_pod, reads) => (reads < 3 ? pendingStatus() : reads < 5 ? pendingStatus('Unschedulable', '0/4 nodes are available: pod triggered scale-up') : readyStatus('10.2.0.9'));
    kube.events = [{ reason: 'Pulled', message: 'Container image "worker:test" already present on machine', involvedObject: { fieldPath: 'spec.containers{runner}' } }];
    expect((await run({ jobClass: 'job' }, { waits, timings })).success).toBe(true);
    expect(waits.map((w) => w.reason)).toEqual([
      'not scheduled (Unschedulable: 0/3 nodes are available: 3 Insufficient cpu.)',
      'not scheduled (Unschedulable: 0/4 nodes are available: pod triggered scale-up)',
    ]);
    expect(timings[0]).toMatchObject({ backend: 'pod', runner_class: 'job', workspace: 'emptyDir', warm: false, ms: { pull: 0 } });
  });

  it('fails at once, with the reason, when the image cannot be pulled', async () => {
    kube.podStatus = () => ({ phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'True' }],
      containerStatuses: [{ name: 'runner', state: { waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image "worker:test": manifest unknown' } } }] });
    const outcome = await run({ jobClass: 'job' });
    expect(outcome.success).toBe(false);
    expect(outcome.error).toBe('runner_pod_not_ready: runner pod eve-runner-att-1-1d1b5a21 cannot start: container runner waiting: ImagePullBackOff (Back-off pulling image "worker:test": manifest unknown)'.replace('1d1b5a21', outcome.error!.match(/eve-runner-att-1-([0-9a-f]{8})/)![1]));
    expect(kube.deleted('Pod')).toHaveLength(1);
  });

  it('keeps waiting through a passing API error while the pod starts', async () => {
    kube.readPodFailures = 2;
    expect((await run({ jobClass: 'job' })).success).toBe(true);
  });

  it('fails at once when the pod is deleted before it is ready', async () => {
    kube.podStatus = (pod) => { kube.vanish(pod.metadata.namespace, pod.metadata.name); return pendingStatus(); };
    const outcome = await run({ jobClass: 'job' });
    expect(outcome.success).toBe(false);
    expect(outcome.error).toMatch(/runner_pod_not_ready: .* cannot start: the pod was deleted before it was ready/);
  });

  it('does not end a running job on a passing API error while it follows the pod', async () => {
    let reads = 0;
    const outcome = await dispatchToRunnerPod(submit, {
      pod: { jobClass: 'job', timeoutSeconds: 1200 },
      readResult: async () => {
        reads += 1;
        // Mid-job, the API server stops answering for three polls; then the pod has ended.
        if (reads === 1) kube.readPodFailures = 3;
        return reads > 4 ? { success: true, exit_code: 0 } : null;
      },
    });
    expect(outcome.success).toBe(true);
    expect(kube.deleted('Pod')).toHaveLength(1);
  });

  it('fails at the ready timeout with the last reason, below the init watchdog', async () => {
    vi.stubEnv('EVE_K8S_POD_READY_TIMEOUT', '30ms');
    kube.podStatus = () => pendingStatus();
    const outcome = await run({ jobClass: 'job' });
    expect(outcome.success).toBe(false);
    expect(outcome.error).toMatch(/^runner_pod_not_ready: runner pod eve-runner-att-1-[0-9a-f]{8} was not ready within 0s: not scheduled \(Unschedulable: 0\/3 nodes are available: 3 Insufficient cpu\.\)$/);
  });
});
