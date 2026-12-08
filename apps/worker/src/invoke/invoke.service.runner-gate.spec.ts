import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessInvocation, PreparedAgentJob, RunnerResultReport } from '@eve/shared';

/**
 * In a runner pod the egress self-check runs beside the job's preparation.
 * InvokeService waits for it (`beforeJobCode`) before skills resolution and
 * anything the project controls: workspace hooks, the harness, the release
 * hook. A refusal stops the job there and is what the executor reports.
 */
const steps = vi.hoisted(() => [] as string[]);

vi.mock('@eve/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@eve/shared')>()),
  createJobUserHome: vi.fn().mockResolvedValue(os.tmpdir()),
  writeEveCredentials: vi.fn().mockResolvedValue(null),
  materializeWorkspaceSkills: vi.fn(async () => { steps.push('skills'); return { materialized: [] }; }),
  runAcquireHooks: vi.fn(async () => { steps.push('hooks'); }),
  runReleaseHook: vi.fn(async () => { steps.push('release'); }),
  spawnHarnessProcess: vi.fn(() => { steps.push('harness'); throw new Error('spawned'); }),
}));

import { InvokeService } from './invoke.service';

const made: string[] = [];
const savedDb = process.env.DATABASE_URL;
beforeEach(() => {
  delete process.env.DATABASE_URL;
  delete process.env.EVE_RUNTIME;
  process.env.EVE_API_URL = 'http://eve-api.test';
});
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  steps.length = 0;
  if (savedDb === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedDb;
});

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

function service(beforeJobCode: () => Promise<RunnerResultReport | null>) {
  const repo = tmp('eve-gate-repo-');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  const invocation = {
    jobId: 'shop-9', attemptId: '00000000-0000-0000-0000-000000000009', projectId: 'proj_shop', text: 'go',
    harness: 'claude', repoUrl: `file://${repo}`, workspacePath: tmp('eve-gate-ws-'),
  } as unknown as HarnessInvocation;
  const client = {
    emitEvent: vi.fn(async () => undefined),
    updateRuntimeMeta: vi.fn(async () => undefined),
    createThreadMessage: vi.fn(async () => undefined),
    writeBackCredential: vi.fn(async () => undefined),
  };
  const prepared = { invocation, secrets: [], rule_profiles: { 'harness.checkout_settings': 'audit' } } as unknown as PreparedAgentJob;
  const svc = InvokeService.forRunner(prepared, client as never, { appendLog: () => undefined }, { beforeJobCode });
  (svc as unknown as Record<string, unknown>).resolveEveAgentCliCommand = vi.fn().mockResolvedValue({ binary: 'eve-agent-cli', prefixArgs: [] });
  return { svc, invocation };
}

const refused: RunnerResultReport = { success: false, exit_code: 1, error_code: 'egress_not_enforced', error: 'egress policy not enforced' };

describe('the self-check gate in a runner pod', () => {
  it('checks out the workspace before the check is recorded, and runs nothing after the gate until it is', async () => {
    let release!: (value: RunnerResultReport | null) => void;
    const gate = new Promise<RunnerResultReport | null>((resolve) => { release = resolve; });
    const { svc, invocation } = service(() => gate);
    const run = svc.execute(invocation);
    await vi.waitFor(() => expect(fs.existsSync(path.join(invocation.workspacePath!, 'repo', 'README.md'))).toBe(true));
    await new Promise((r) => setTimeout(r, 30));
    expect(steps).toEqual([]);
    release(null);
    await run;
    expect(steps).toEqual(expect.arrayContaining(['skills', 'hooks', 'harness']));
    expect(steps.indexOf('skills')).toBeLessThan(steps.indexOf('hooks'));
    expect(svc.refusedBeforeJobCode()).toBeUndefined();
  });

  it('stops at the gate on a refusal: no skills, hooks, harness or release hook, and keeps the refusal', async () => {
    const { svc, invocation } = service(async () => refused);
    const result = await svc.execute(invocation);
    expect(result.success).toBe(false);
    expect(steps).toEqual([]);
    expect(svc.refusedBeforeJobCode()).toEqual(refused);
  });
});
