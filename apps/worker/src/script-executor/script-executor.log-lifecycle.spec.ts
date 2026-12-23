import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runGit, type PreparedScriptJob, type RunnerSubmit } from '@eve/shared';

/**
 * A script step of a workflow with `hints.log: lifecycle`, run for real: its
 * command, its output and its error text stay in the process that ran it.
 */
const SECRET = 'the-private-words';

const runner = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock('@eve/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@eve/shared')>();
  return {
    ...actual,
    ensureToolchains: vi.fn(async () => { throw new actual.ToolchainProvisionError(`Setup failed: ${SECRET}`, 'python', 'acme/toolchain-python:1'); }),
  };
});
vi.mock('@eve/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@eve/db')>()),
  runnerModeFor: vi.fn(async () => ({ profile: 'legacy', podsOnly: false, required: false })),
}));
vi.mock('../invoke/runner-dispatch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../invoke/runner-dispatch.js')>()),
  dispatchToRunnerPod: runner.dispatch,
}));

import { ScriptExecutorService } from './script-executor.service.js';

const made: string[] = [];
const printed: string[] = [];
const ENV = ['EVE_RUNTIME', 'EVE_SCRIPT_K8S_RUNNER', 'EVE_RUNNER_SELF_TERMINATE', 'EVE_API_URL', 'EVE_INTERNAL_CORE_KEY', 'DATABASE_URL'];
const saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));

beforeEach(() => {
  for (const key of ENV) delete process.env[key];
  process.env.EVE_API_URL = 'http://eve-api.test';
  const record = (chunk: unknown) => { printed.push(String(chunk)); return true; };
  vi.spyOn(process.stdout, 'write').mockImplementation(record);
  vi.spyOn(process.stderr, 'write').mockImplementation(record);
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation((...args) => { printed.push(args.join(' ')); });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  runner.dispatch.mockReset();
  printed.length = 0;
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** As a runner pod runs a step. */
async function inRunner(script: Partial<PreparedScriptJob>) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'eve-quiet-script-'));
  made.push(repo);
  if (script.git) {
    for (const args of [['init', '-q', '-b', 'main'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first']]) {
      await runGit(args, { cwd: repo });
    }
  }
  const rows: Array<{ type: string; content: Record<string, unknown> }> = [];
  const meta: unknown[] = [];
  const submit = { project_id: 'proj_letters', job_token: 'job-token', script: {
    command: `echo ${SECRET}; echo ${SECRET} >&2`, timeout_seconds: 20, repo_url: `file://${repo}`, default_branch: 'main', secrets: [], ...script,
  } } as unknown as Pick<RunnerSubmit, 'project_id' | 'job_token'> & { script: PreparedScriptJob };
  const service = ScriptExecutorService.forRunner(submit as never, { updateRuntimeMeta: async (update: unknown) => { meta.push(update); } } as never,
    { appendLog: (type, content) => { rows.push({ type, content }); } });
  const result = await service.execute('letters-1.2', `att-quiet-${process.pid}-${made.length}`);
  return { rows, meta, result, git: service.runnerGitMeta() };
}

describe('hints.log: lifecycle on a script step', () => {
  it('without the setting, keeps its output as before', async () => {
    const { rows, result } = await inRunner({});
    expect(result).toMatchObject({ success: true, exitCode: 0, stdout: expect.stringContaining(SECRET), stderr: expect.stringContaining(SECRET) });
    expect(JSON.stringify(rows.filter((row) => row.type === 'output'))).toContain(SECRET);
    expect(JSON.stringify(rows.filter((row) => row.type === 'status'))).toContain(SECRET);
  });

  it('with it, keeps the exit code and duration, and none of the command or its output', async () => {
    const ok = await inRunner({ log: 'lifecycle' });
    expect(ok.result).toEqual({ success: true, exitCode: 0, durationMs: expect.any(Number) });
    expect(ok.rows.at(-1)).toEqual({ type: 'status', content: { timestamp: expect.any(String), exit_code: 0, duration_ms: expect.any(Number) } });
    expect(ok.rows.filter((row) => row.type === 'output').length).toBeGreaterThan(0);

    const failed = await inRunner({ log: 'lifecycle', command: `echo ${SECRET} >&2; exit 3` });
    expect(failed.result).toEqual({ success: false, exitCode: 3, durationMs: expect.any(Number), error: 'script_failed: The script ended with an error' });
    expect(failed.rows.at(-1)).toMatchObject({ type: 'error', content: { exit_code: 3 } });

    expect(JSON.stringify([ok, failed, printed])).not.toContain(SECRET);
  });

  it('names a timeout and a workspace that could not be prepared by their codes', async () => {
    const slow = await inRunner({ log: 'lifecycle', command: `echo ${SECRET}; sleep 5`, timeout_seconds: 0.2 });
    expect(slow.result).toMatchObject({ success: false, error: 'script_timeout: The script ran past its time limit', errorCode: 'script_timeout' });
    const missing = await inRunner({ log: 'lifecycle', repo_url: `file:///nowhere/${SECRET}` });
    expect(missing.result).toMatchObject({ success: false, error: 'workspace_failed: The workspace could not be prepared' });
    expect(JSON.stringify([slow, missing])).not.toContain(SECRET);
  });

  it('records a failed toolchain by its code, and its error text only without the setting', async () => {
    const full = await inRunner({ toolchains: ['python'] });
    expect(JSON.stringify(full.meta)).toContain(SECRET);
    const kept = await inRunner({ toolchains: ['python'], log: 'lifecycle' });
    expect(kept.meta).toEqual([{ toolchains: expect.objectContaining({ error_code: 'toolchain_unavailable' }) }]);
    expect(JSON.stringify(kept)).not.toContain(SECRET);
  });

  it('reports how many commits it made, and which only without the setting', async () => {
    const git = { command: 'echo sorted > sorted.txt', git: { ref: 'main', commit: 'auto', commit_message: 'job output' }, git_ref: { ref: 'main', source: 'explicit' } } as never as Partial<PreparedScriptJob>;
    expect((await inRunner(git)).git).toMatchObject({ resolved_ref: 'main', commits: [expect.stringMatching(/^[0-9a-f]{40}$/)] });
    expect((await inRunner({ ...git, log: 'lifecycle' })).git).toEqual({ ref_source: 'explicit', pushed: false, commit_count: 1 });
  });

  it("reads the job's stored hints in the worker, tells the runner pod, and filters what the pod answers", async () => {
    Object.assign(process.env, { EVE_RUNTIME: 'k8s', EVE_SCRIPT_K8S_RUNNER: 'true', EVE_INTERNAL_CORE_KEY: 'core-key', DATABASE_URL: 'postgres://eve@db/eve' });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.endsWith('/secrets/resolve')
      ? Response.json({ data: [] }) : Response.json({ access_token: 'job-token', token_type: 'bearer', expires_at: 0 }))));
    const db = Object.assign(async (strings: TemplateStringsArray) => (strings.join('?').includes('FROM projects p')
      ? [{ repo_url: 'https://git.example.com/letters.git', slug: 'letters', org_slug: 'acme', branch: 'main' }] : []), { json: (v: unknown) => v });
    runner.dispatch.mockResolvedValue({ success: true, exitCode: 0, resultReport: { success: true, exit_code: 0, stdout: SECRET, stderr: SECRET } });
    const run = async (hints: Record<string, unknown>) => {
      const service = new ScriptExecutorService(db as never);
      (service as unknown as { jobs: unknown }).jobs = { findById: async () => ({ id: 'letters-1.2', project_id: 'proj_letters', execution_type: 'script',
        script_command: 'sort', phase: 'active', hints }), updateRuntimeMeta: async () => undefined, markExecutionStarted: async () => undefined };
      return service.execute('letters-1.2', 'att_1');
    };

    const quiet = await run({ log: 'lifecycle' });
    expect(quiet).toMatchObject({ success: true, exitCode: 0, runnerReported: true });
    expect(JSON.stringify(quiet)).not.toContain(SECRET);
    expect(runner.dispatch.mock.calls[0][0].script).toMatchObject({ log: 'lifecycle' });

    expect(await run({})).toMatchObject({ stdout: SECRET });
    expect(runner.dispatch.mock.calls[1][0].script).not.toHaveProperty('log');
  });
});
