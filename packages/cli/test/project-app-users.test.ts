import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleProject } from '../src/commands/project';

vi.mock('../src/lib/client', () => ({
  requestJson: vi.fn(),
  requestRaw: vi.fn(),
}));

import { requestJson } from '../src/lib/client';

const context = { apiUrl: 'http://example.test', token: 'token', profile: null, profileName: null, projectId: 'proj_shop' } as any;
const ada = { id: 'apu_1', project_id: 'proj_shop', env_name: 'production', email: 'ada@example.com', created_at: '2026-12-03T10:00:00.000Z', last_sign_in_at: null };

describe('eve project app-users', () => {
  let logs: string[];

  beforeEach(() => {
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => { logs.push(String(line)); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(requestJson).mockReset();
  });

  it('needs --env, since each environment keeps its own app users', async () => {
    await expect(handleProject('app-users', ['list'], {}, context)).rejects.toThrow(/--env is required/);
    expect(requestJson).not.toHaveBeenCalled();
  });

  it('lists one environment, optionally by address', async () => {
    vi.mocked(requestJson).mockResolvedValue({ data: [ada], pagination: { total: 1 } });
    await handleProject('app-users', ['list'], { env: 'production', email: 'ada@example.com' }, context);
    expect(requestJson).toHaveBeenCalledWith(context, '/projects/proj_shop/envs/production/app-users?email=ada%40example.com');
    expect(logs.join('\n')).toContain('ada@example.com');
    expect(logs.join('\n')).toContain('1 of 1 in production');
  });

  it('shows and removes by id, through the API that refuses on failure', async () => {
    vi.mocked(requestJson).mockResolvedValue(ada);
    await handleProject('app-users', ['show', 'apu_1'], { env: 'production', json: true }, context);
    expect(requestJson).toHaveBeenLastCalledWith(context, '/projects/proj_shop/envs/production/app-users/apu_1');

    await handleProject('app-users', ['remove', 'apu_1'], { env: 'staging', project: 'proj_other' }, context);
    expect(requestJson).toHaveBeenLastCalledWith(context, '/projects/proj_other/envs/staging/app-users/apu_1', { method: 'DELETE' });
    expect(logs.at(-1)).toMatch(/removed from staging/);
  });

  it('passes a refusal on instead of reporting success', async () => {
    vi.mocked(requestJson).mockRejectedValue(new Error('HTTP 403: DELETE ...'));
    await expect(handleProject('app-users', ['remove', 'apu_1'], { env: 'production' }, context)).rejects.toThrow(/403/);
    expect(logs).toHaveLength(0);
  });
});
