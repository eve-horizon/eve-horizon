import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchToRunnerPod } from './runner-dispatch.js';
import { setRunnerKube } from './runner-kube.js';
import { resetSandboxDiscovery } from './sandbox-claim-backend.js';
import { FakeRunnerKube, pendingStatus, readyStatus } from './__tests__/fake-runner-kube.js';

const state = vi.hoisted(() => ({ ready: false }));
let kube: FakeRunnerKube;

const submit = { kind: 'agent' as const, job_id: 'job_test', attempt_id: 'attempt_test', project_id: 'proj_test', job_token: 't', api_url: 'http://api.test' };
beforeEach(() => {
  state.ready = false;
  kube = new FakeRunnerKube();
  kube.crds = false;
  kube.podStatus = () => (state.ready ? readyStatus('10.0.0.1') : pendingStatus('', ''));
  setRunnerKube(kube);
  resetSandboxDiscovery();
  vi.stubEnv('EVE_K8S_POD_POLL_MS', '1');
  vi.stubEnv('EVE_RUNNER_IMAGE', 'runtime:test');
  vi.stubEnv('EVE_K8S_RUNNER_POLL_MS', '1');
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); setRunnerKube(null); });

function run(controller: AbortController, onCreated?: () => Promise<void>, readResult = async () => null) {
  return dispatchToRunnerPod(submit, { pod: {}, readResult, onPodCreated: onCreated, signal: controller.signal });
}

describe('dedicated runner cancellation', () => {
  it('creates no resources for a job cancelled before dispatch', async () => {
    const controller = new AbortController();
    controller.abort(new Error('job_cancelled'));
    await expect(run(controller)).rejects.toThrow('job_cancelled');
    expect(kube.calls).toEqual([]);
  });

  it('deletes a runner cancelled during startup with a bounded grace period', async () => {
    const controller = new AbortController();
    await expect(run(controller, async () => { controller.abort(new Error('job_cancelled')); }))
      .rejects.toThrow('job_cancelled');
    expect(kube.calls).toContainEqual(expect.arrayContaining(['delete Pod', 'grace=5']));
  });

  it('stops waiting for the result and removes the running pod', async () => {
    const controller = new AbortController(); state.ready = true;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ accepted: true }), { status: 202 })));
    const readResult = vi.fn(async () => { controller.abort(new Error('job_cancelled')); return null; });
    await expect(run(controller, undefined, readResult)).rejects.toThrow('job_cancelled');
    expect(kube.calls).toContainEqual(expect.arrayContaining(['delete Pod', 'grace=5']));
  });
});
