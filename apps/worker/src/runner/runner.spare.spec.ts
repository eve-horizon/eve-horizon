import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createRunnerInboundKey } from '@eve/shared';
import { createRunnerApp } from './runner.app.js';

/**
 * A spare runner pod (runner-pods.md, spares) takes one job of its own
 * project only, and ends when nobody takes it within its idle life. Its job's
 * egress self-check runs as for any job, beside the preparation.
 */
const PLATFORM = ['DATABASE_URL', 'EVE_INTERNAL_API_KEY', 'EVE_INTERNAL_CORE_KEY', 'EVE_RUNNER_SELF_TERMINATE'];
const SPARE = ['EVE_RUNNER_SPARE_PROJECT_ID', 'EVE_RUNNER_SPARE_IDLE_SECONDS'];
const saved = Object.fromEntries([...PLATFORM, ...SPARE, 'EVE_RUNNER_INBOUND_KEY_SHA256'].map((k) => [k, process.env[k]]));
const inbound = createRunnerInboundKey();
const apps: NestFastifyApplication[] = [];

const submit = (projectId: string) => ({
  kind: 'agent', job_id: 'shop-1', attempt_id: 'att-a', project_id: projectId, job_token: 'job-token-a', api_url: 'http://eve-api.test',
  agent: { invocation: { jobId: 'shop-1', attemptId: 'att-a', projectId, text: 'hello' }, secrets: [] },
});

beforeEach(() => {
  for (const key of PLATFORM) delete process.env[key];
  process.env.EVE_RUNNER_INBOUND_KEY_SHA256 = inbound.sha256;
  process.env.EVE_RUNNER_SPARE_PROJECT_ID = 'proj_shop';
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 201 })));
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function runner() {
  const executor = { run: vi.fn(async () => ({ success: true, exit_code: 0 })) };
  const app = await createRunnerApp({ executor, selfCheck: async () => null, logger: false });
  apps.push(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const post = (body: unknown) => app.getHttpAdapter().getInstance().inject({
    method: 'POST', url: '/runner/submit', headers: { 'x-eve-runner-key': inbound.key }, payload: body as Record<string, unknown>,
  });
  return { executor, post };
}

describe('a spare runner pod', () => {
  it("refuses another project's job and takes its own", async () => {
    const { executor, post } = await runner();
    expect((await post(submit('proj_other'))).statusCode).toBe(409);
    expect(executor.run).not.toHaveBeenCalled();
    expect((await post(submit('proj_shop'))).statusCode).toBe(202);
    await vi.waitFor(() => expect(executor.run).toHaveBeenCalledTimes(1));
    expect((await post(submit('proj_shop'))).statusCode).toBe(409);
  });

  it('exits when not taken within its idle life, and not once taken', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    process.env.EVE_RUNNER_SPARE_IDLE_SECONDS = '0.05';
    await runner();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));

    exit.mockClear();
    const { post } = await runner();
    expect((await post(submit('proj_shop'))).statusCode).toBe(202);
    await new Promise((r) => setTimeout(r, 120));
    expect(exit).not.toHaveBeenCalled();
  });
});

