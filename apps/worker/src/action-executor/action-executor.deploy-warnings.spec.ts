import { describe, expect, it, vi } from 'vitest';
import { ActionExecutorService } from './action-executor.service.js';

describe('ActionExecutorService.handleDeploy warnings', () => {
  it('says in the output what the deploy went on without doing', async () => {
    const deployer = {
      deploy: vi.fn().mockResolvedValue({
        envId: 'env_1',
        state: 'ready',
        k8sStatus: { ready: true, availableReplicas: 1, desiredReplicas: 1, conditions: [] },
        warnings: ['Managed DB for service "db" holds 25 Gi, so its size stays at 40Gi'],
      }),
    };
    const service = new ActionExecutorService(null as never, deployer as never, {} as never);
    const appendLog = vi.fn().mockResolvedValue(undefined);
    Object.assign(service, {
      envs: { findByProjectAndName: async () => ({ id: 'env_1', project_id: 'proj_1', name: 'staging' }), update: async () => null },
      appendLog,
      computePreviewUrl: async () => null,
    });

    await (service as unknown as { handleDeploy: (...args: unknown[]) => Promise<unknown> })
      .handleDeploy('att_1', 'proj_1', { env_name: 'staging', release_id: 'rel_1' });

    expect(appendLog.mock.calls.filter(([, type]) => type === 'warning')).toEqual([
      ['att_1', 'warning', expect.objectContaining({ message: 'Managed DB for service "db" holds 25 Gi, so its size stays at 40Gi' })],
    ]);
  });
});
