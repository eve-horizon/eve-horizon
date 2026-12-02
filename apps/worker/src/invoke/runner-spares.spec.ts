import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runnerPoolKey, runnerRuntimeFor, runnerSpareKey, type RunnerStartupTiming } from '@eve/shared';
import { dispatchToRunnerPod } from './runner-dispatch.js';
import { ensureSpare, spareBuild } from './runner-spares.js';
import { setRunnerKube } from './runner-kube.js';
import { resetSandboxDiscovery } from './sandbox-claim-backend.js';
import { FakeRunnerKube, readyStatus } from './__tests__/fake-runner-kube.js';

/**
 * Spare runner pods (runner-pods.md, spares): a pristine pod per active
 * project and class, created with the project's labels. A job takes a spare
 * of its own project and class by annotating it under its resourceVersion
 * (never relabelling it), submits with the key derived for that pod, and a
 * new spare is started for the project's next job.
 */
vi.mock('../network/runner-egress.js', () => ({
  ensureRunnerEgress: vi.fn(async () => undefined),
  runnerEgressIsStrict: vi.fn(async () => false),
}));

const POOL_KEY = 'pool-key-for-test';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const submit = { kind: 'agent' as const, job_id: 'shop-1', attempt_id: 'att-1', project_id: 'proj_shop', job_token: 't', api_url: 'http://api.test', self_check: 'enforce' as const };
const spares = { count: 1, idleSeconds: 900, maxTotal: 4 };
let kube: FakeRunnerKube;
let submitted: Array<{ url: string; key: string }> = [];

const build = () => spareBuild(runnerPoolKey()!.sha256, runnerRuntimeFor('gvisor'));

function sparePod(name: string, opts: { project?: string; cls?: string; taken?: boolean; ip?: string; ageS?: number; ready?: boolean; build?: string } = {}) {
  const status = readyStatus(opts.ip ?? '10.4.0.1');
  return {
    kind: 'Pod',
    metadata: {
      name,
      namespace: 'eve-runners',
      uid: `uid-${name}`,
      resourceVersion: '7',
      creationTimestamp: new Date(Date.now() - (opts.ageS ?? 60) * 1000).toISOString(),
      labels: {
        'eve.type': 'runner',
        'eve.horizon/runner': 'true',
        'eve.horizon/job-class': opts.cls ?? 'chat',
        'eve.horizon/project-id': opts.project ?? 'proj_shop',
        'eve.horizon/spare': 'true',
        'eve.horizon/spare-build': opts.build ?? build(),
      },
      annotations: opts.taken ? { 'eve.horizon/taken-by': 'att-0' } : {},
    },
    status: opts.ready === false ? { ...status, conditions: [{ type: 'Ready', status: 'False' }] } : status,
  };
}

beforeEach(() => {
  kube = new FakeRunnerKube();
  kube.pools = { 'eve-runner-chat': 0, 'eve-runner-job': 0, 'eve-runner-heavy': 0 };
  setRunnerKube(kube);
  resetSandboxDiscovery();
  submitted = [];
  vi.stubEnv('EVE_RUNNER_POOL_KEY', POOL_KEY);
  vi.stubEnv('EVE_RUNNER_IMAGE', 'worker:test');
  vi.stubEnv('EVE_RUNNER_NAMESPACE', 'eve-runners');
  vi.stubEnv('EVE_K8S_RUNNER_POLL_MS', '1');
  vi.stubEnv('EVE_K8S_POD_POLL_MS', '1');
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
    if (url.endsWith('/health')) return new Response('{}', { status: 200 });
    if (url.endsWith('/runner/submit')) {
      submitted.push({ url, key: init?.headers?.['x-eve-runner-key'] ?? '' });
      // The pod that ran the job ends; other spares stay as they were.
      kube.phase = 'Succeeded';
      const host = new URL(url).hostname;
      for (const pod of kube.standing) if (pod.status?.podIP === host) pod.status = { ...pod.status, phase: 'Succeeded' };
      return new Response('{"accepted":true}', { status: 202 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); setRunnerKube(null); });

function run(opts: { spares?: typeof spares; jobClass?: 'chat' | 'job' | 'heavy'; toolchains?: string[]; timings?: RunnerStartupTiming[] } = {}) {
  return dispatchToRunnerPod(submit, {
    spares: 'spares' in opts ? opts.spares : spares,
    pod: { jobClass: opts.jobClass ?? 'chat', timeoutSeconds: 1200, runtimeClass: 'gvisor', toolchains: opts.toolchains },
    readResult: async () => (submitted.length > 0 ? { success: true, exit_code: 0 } : null),
    onStartupTiming: async (timing) => { opts.timings?.push(timing); },
  });
}

const podsCreated = () => kube.created.filter((o) => o.kind === 'Pod');
const sparesCreated = () => podsCreated().filter((o) => o.metadata?.labels?.['eve.horizon/spare'] === 'true');
const jobPodsCreated = () => podsCreated().filter((o) => o.metadata?.labels?.['eve.horizon/spare'] !== 'true');

describe('spare runner pods', () => {
  it("takes the project's spare: annotates it (no label change), submits with its derived key, and starts the next spare", async () => {
    kube.standing = [sparePod('eve-spare-chat-a', { ip: '10.4.0.7' })];
    const timings: RunnerStartupTiming[] = [];
    const outcome = await run({ timings });
    expect(outcome.success).toBe(true);
    expect(submitted).toEqual([{ url: 'http://10.4.0.7:4749/runner/submit', key: runnerSpareKey(POOL_KEY, 'eve-spare-chat-a').key }]);
    expect(kube.calls).toContainEqual(['annotate Pod', 'eve-runners', 'eve-spare-chat-a',
      'eve.horizon/taken-by=att-1', 'eve.attempt_id=att-1', 'eve.job_id=shop-1', 'cluster-autoscaler.kubernetes.io/safe-to-evict=false']);
    expect(kube.standing[0].metadata.labels['eve.horizon/attempt-id']).toBeUndefined();
    expect(jobPodsCreated()).toEqual([]);
    expect(timings).toEqual([expect.objectContaining({ backend: 'spare', warm: true })]);
    await vi.waitFor(() => expect(sparesCreated()).toHaveLength(1));
  });

  it("starts the next spare only once the job's pod is gone, never beside a starting job", async () => {
    // A pod booting beside a job that is starting competes with it for the
    // node's CPU: on a two-vCPU runner node that cost each turn about 3 s.
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const original = fetchMock.getMockImplementation()!;
    const sparesAtSubmit: number[] = [];
    fetchMock.mockImplementation(async (url: string, init?: unknown) => {
      if (url.endsWith('/runner/submit')) sparesAtSubmit.push(sparesCreated().length);
      return original(url, init);
    });
    for (const standing of [[sparePod('eve-spare-chat-a', { ip: '10.4.0.7' })], []]) {
      kube = new FakeRunnerKube(); kube.pools = { 'eve-runner-chat': 0 }; setRunnerKube(kube); submitted = [];
      kube.standing = standing;
      expect((await run()).success).toBe(true);
      await vi.waitFor(() => expect(sparesCreated()).toHaveLength(1));
      const jobPod = standing[0]?.metadata.name ?? jobPodsCreated()[0].metadata.name;
      const removed = kube.calls.findIndex((c) => c[0] === 'delete Pod' && c[2] === jobPod);
      const spareCreated = kube.calls.findIndex((c) => c[0] === 'create Pod' && c[2] === sparesCreated()[0].metadata.name);
      expect(removed).toBeGreaterThanOrEqual(0);
      expect(spareCreated).toBeGreaterThan(removed);
    }
    expect(sparesAtSubmit).toEqual([0, 0]);
  });

  it('creates the next spare with the project label from birth, its key hash and its project, and no job', async () => {
    await run();
    await vi.waitFor(() => expect(sparesCreated()).toHaveLength(1));
    const spare = sparesCreated()[0];
    expect(spare.metadata.labels).toEqual(expect.objectContaining({
      'eve.horizon/project-id': 'proj_shop', 'eve.horizon/job-class': 'chat', 'eve.horizon/spare': 'true', 'eve.horizon/runner': 'true',
    }));
    expect(spare.metadata.labels['eve.horizon/attempt-id']).toBeUndefined();
    const env = Object.fromEntries((spare.spec.containers[0].env as Array<{ name: string; value: string }>).map((e) => [e.name, e.value]));
    expect(env.EVE_RUNNER_INBOUND_KEY_SHA256).toBe(sha256(runnerSpareKey(POOL_KEY, spare.metadata.name).key));
    expect(env.EVE_RUNNER_SPARE_PROJECT_ID).toBe('proj_shop');
    expect(env.EVE_RUNNER_SPARE_IDLE_SECONDS).toBe('900');
    expect(env.EVE_RUNNER_POOL_KEY_SHA256).toBeUndefined();
    expect(JSON.stringify(spare)).not.toContain('shop-1');
  });

  it("never takes another project's or class's spare, a taken one, or one not Ready", async () => {
    kube.standing = [
      sparePod('other-project', { project: 'proj_other' }),
      sparePod('other-class', { cls: 'job' }),
      sparePod('already-taken', { taken: true }),
      sparePod('not-ready', { ready: false }),
    ];
    const outcome = await run();
    expect(outcome.success).toBe(true);
    expect(kube.calls.filter((c) => c[0] === 'annotate Pod')).toEqual([]);
    expect(jobPodsCreated()).toHaveLength(1);
  });

  it('moves to the next spare when another worker took the first', async () => {
    kube.standing = [sparePod('newer', { ageS: 10, ip: '10.4.0.2' }), sparePod('older', { ageS: 100, ip: '10.4.0.3' })];
    kube.conflictOn.add('newer');
    const outcome = await run();
    expect(outcome.success).toBe(true);
    expect(submitted.map((s) => s.url)).toEqual(['http://10.4.0.3:4749/runner/submit']);
  });

  it('falls back to a fresh pod when the spare does not answer, and deletes the spare', async () => {
    kube.standing = [sparePod('silent', { ip: '10.4.0.9' })];
    vi.stubEnv('EVE_SPARE_HEALTH_TIMEOUT_MS', '20');
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: unknown) => {
      if (url.startsWith('http://10.4.0.9')) throw new Error('connect ECONNREFUSED');
      return original(url, init);
    });
    const outcome = await run();
    expect(outcome.success).toBe(true);
    expect(kube.deleted('Pod').some((c) => c[2] === 'silent')).toBe(true);
    expect(jobPodsCreated()).toHaveLength(1);
  });

  it('keeps no more spares than the count, nor than the instance total', async () => {
    kube.standing = [sparePod('mine', { taken: false })];
    kube.conflictOn.add('mine');
    await run({ spares: { count: 1, idleSeconds: 900, maxTotal: 4 } });
    await new Promise((r) => setTimeout(r, 20));
    expect(sparesCreated()).toEqual([]);

    kube = new FakeRunnerKube(); kube.pools = { 'eve-runner-chat': 0 }; setRunnerKube(kube); submitted = [];
    kube.standing = [sparePod('a', { project: 'p1' }), sparePod('b', { project: 'p2' })];
    await run({ spares: { count: 1, idleSeconds: 900, maxTotal: 2 } });
    await new Promise((r) => setTimeout(r, 20));
    expect(sparesCreated()).toEqual([]);
  });

  it('never takes a spare of another build (an older release) or one close to its idle exit, and deletes stale ones', async () => {
    kube.standing = [sparePod('old-build', { build: 'deadbeefdeadbeef' }), sparePod('about-to-exit', { ageS: 870 })];
    const outcome = await run();
    expect(outcome.success).toBe(true);
    expect(kube.calls.filter((c) => c[0] === 'annotate Pod')).toEqual([]);
    expect(jobPodsCreated()).toHaveLength(1);
    await vi.waitFor(() => expect(kube.deleted('Pod').some((c) => c[2] === 'old-build')).toBe(true));
  });

  it('gives a spare that will not take the job up for a fresh pod, deleting the spare first', async () => {
    kube.standing = [sparePod('refuses', { ip: '10.4.0.5' })];
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: unknown) => {
      if (url === 'http://10.4.0.5:4749/runner/submit') return new Response('{"message":"This runner is a spare for another project"}', { status: 409 });
      return original(url, init);
    });
    const outcome = await run();
    expect(outcome.success).toBe(true);
    expect(kube.deleted('Pod').some((c) => c[2] === 'refuses')).toBe(true);
    expect(jobPodsCreated()).toHaveLength(1);
  });

  it('gives a spare its idle life on top of a plain pod deadline, whatever job started it', async () => {
    await run();
    await vi.waitFor(() => expect(sparesCreated()).toHaveLength(1));
    expect(sparesCreated()[0].spec.activeDeadlineSeconds).toBe(900 + 7200);
  });

  it('starts one spare at a time per project and class, however many jobs ask at once', async () => {
    const asks = Array.from({ length: 5 }, () => ensureSpare({
      namespace: 'eve-runners', projectId: 'proj_shop', jobClass: 'chat', settings: { count: 1, idleSeconds: 900, maxTotal: 4 },
      poolKey: POOL_KEY, build: build(),
    }));
    const results = await Promise.all(asks);
    expect(results.filter((r) => r === 'created')).toHaveLength(1);
    expect(sparesCreated()).toHaveLength(1);
  });

  it('is off without the setting, for heavy jobs, and for jobs that vary the pod', async () => {
    kube.standing = [sparePod('spare', { cls: 'chat' })];
    for (const opts of [{ spares: undefined }, { jobClass: 'heavy' as const }, { toolchains: ['python'] }]) {
      await run(opts);
    }
    expect(kube.calls.filter((c) => c[0] === 'annotate Pod')).toEqual([]);
    expect(sparesCreated()).toEqual([]);
  });
});
