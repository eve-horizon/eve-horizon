import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnvironmentsService } from './environments.service';

// `eve env deploy` prints the response's warnings, also when the deploy is ready.
describe('EnvironmentsService deploy warnings', () => {
  const workerUrl = process.env.WORKER_URL;

  beforeEach(() => {
    process.env.WORKER_URL = 'http://worker.test';
  });

  afterEach(() => {
    if (workerUrl === undefined) delete process.env.WORKER_URL;
    else process.env.WORKER_URL = workerUrl;
    vi.unstubAllGlobals();
  });

  it('passes on what the deploy went on without doing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      envId: 'env_1',
      state: 'ready',
      k8sStatus: { ready: true, availableReplicas: 1, desiredReplicas: 1, conditions: [] },
      warnings: ['its size stays at 40Gi'],
    }))));
    const service = Object.create(EnvironmentsService.prototype) as {
      deployRelease: (envId: string, releaseId: string) => Promise<{ warnings?: string[] }>;
      buildDeploymentWarnings: (status: unknown) => string[];
    };

    const status = await service.deployRelease('env_1', 'rel_1');

    expect(status.warnings).toEqual(['its size stays at 40Gi']);
    expect(service.buildDeploymentWarnings(status)).toEqual(['its size stays at 40Gi']);
  });
});
