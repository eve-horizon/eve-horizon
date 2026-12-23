import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runGit, type HarnessInvocation, type HarnessResult } from '@eve/shared';

/**
 * A job with `hints.log: lifecycle` in the agent runtime's own process, run for
 * real against a harness that says SECRET on every channel. The worker's spec
 * covers its two ways of running the same job.
 */
const SECRET = 'the-private-words';

vi.mock('@eve/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@eve/shared')>();
  return {
    ...actual,
    materializeWorkspaceSkills: vi.fn(async () => ({ materialized: [] })),
    resolveBudgetEnforcementConfig: vi.fn(async () => null),
    ensureToolchains: vi.fn(async () => { throw new actual.ToolchainProvisionError(`Setup failed: ${SECRET}`, 'python', 'acme/toolchain-python:1'); }),
  };
});
vi.mock('@eve/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@eve/db')>()),
  governingSecurityProfile: vi.fn(async () => 'legacy'),
  runnerModeFor: vi.fn(async () => ({ profile: 'legacy', podsOnly: false, required: false })),
}));

import { InvokeService } from './invoke.service.js';

const HARNESS = `#!${process.execPath}
const out = (event) => console.log(JSON.stringify(event));
const say = (text) => out({ seq: 2, ts: new Date().toISOString(), kind: 'assistant',
  raw: { type: 'assistant', message: { content: [{ type: 'text', text }], usage: { input_tokens: 11, output_tokens: 7 } } } });
process.stdin.resume();
process.stdin.on('end', () => {
  out({ type: 'llm.call', ts: new Date().toISOString(), provider: 'openai', model: 'gpt-5', source: 'byok', status: 'ok', latency_ms: null,
    usage: { input_tokens: 11, output_tokens: 7, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 } });
  out({ seq: 1, ts: new Date().toISOString(), kind: 'tool_use', tool: 'Read', raw: { type: 'tool_use', input: '${SECRET}' } });
  say('\`\`\`eve-message\\n${SECRET}\\n\`\`\`');
  console.log('a stray line: ${SECRET}');
  console.error('budget_exceeded: ${SECRET} 429 too many requests');
  say('budget_exceeded: ${SECRET}\\n\`\`\`json-result\\n{"eve":{"status":"success","summary":"${SECRET}"}}\\n\`\`\`');
  process.exitCode = EXIT_CODE;
});
`;

const ATTEMPT = '00000000-0000-0000-0000-00000000000b';
const made: string[] = [];
const printed: string[] = [];
const ENV = ['EVE_RUNTIME', 'EVE_API_URL', 'EVE_INTERNAL_CORE_KEY', 'DATABASE_URL', 'WORKSPACE_ROOT', 'EVE_AGENT_CLI_PATH',
  'EVE_AGENT_RUNTIME_EXECUTION_MODE', 'EVE_CLEANUP_WORKSPACE_ON_FAILURE', 'EVE_CLEANUP_WORKSPACE_ON_SUCCESS'];
const saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

beforeEach(() => {
  delete process.env.EVE_RUNTIME;
  delete process.env.EVE_AGENT_RUNTIME_EXECUTION_MODE;
  Object.assign(process.env, { EVE_API_URL: 'http://eve-api.test', EVE_INTERNAL_CORE_KEY: 'core-key', DATABASE_URL: 'postgres://eve@db/eve',
    WORKSPACE_ROOT: tmp('eve-quiet-ws-'), EVE_CLEANUP_WORKSPACE_ON_FAILURE: 'false', EVE_CLEANUP_WORKSPACE_ON_SUCCESS: 'false' });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (String(url).endsWith('/secrets/resolve')
    ? Response.json({ data: [{ key: 'OPENAI_API_KEY', value: 'sk-x', type: 'env_var' }] })
    : Response.json({ access_token: 'job-token', token_type: 'bearer', expires_at: 0 }))));
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => { printed.push(args.map((a) => (a instanceof Error ? a.stack : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  printed.length = 0;
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const JOBS: Record<string, unknown> = {
  'letters-1': { hints: {}, project_id: 'proj_letters' },
  'lead-1': { hints: { coordination: { thread_id: 'thr_lead' } }, project_id: 'proj_letters' },
};

async function run(log: 'lifecycle' | undefined, exitCode: number, extra: Record<string, unknown> = {}) {
  const rows: Array<{ type: string; content: Record<string, unknown> }> = [];
  const sent: unknown[] = [];
  const db = Object.assign(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?');
    if (sql.includes('INSERT INTO execution_logs')) { rows.push({ type: values[1] as string, content: values[2] as Record<string, unknown> }); return [{}]; }
    if (/FROM jobs/.test(sql)) return [JOBS[values[0] as string] ?? { hints: {}, labels: [] }];
    if (/FROM threads/.test(sql)) return [{ project_id: 'proj_letters' }];
    if (/^\s*(INSERT|UPDATE)/.test(sql)) sent.push([sql, ...values]);
    return [];
  }, { json: (value: unknown) => value });
  const cli = path.join(tmp('eve-quiet-cli-'), 'eve-agent-cli.cjs');
  fs.writeFileSync(cli, HARNESS.replace('EXIT_CODE', String(exitCode)), { mode: 0o755 });
  process.env.EVE_AGENT_CLI_PATH = cli;
  const repo = tmp('eve-quiet-repo-');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  if (extra.git) {
    for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'first']]) {
      await runGit(args, { cwd: repo });
    }
  }

  const service = new InvokeService(db as never);
  const inner = service as unknown as Record<string, unknown>;
  inner.jobs = { findById: async (id: string) => ({ id, project_id: 'proj_letters', phase: 'active', hints: {} }),
    updateRuntimeMeta: async (...args: unknown[]) => { sent.push(args); }, markExecutionStarted: async () => undefined };
  const invocation = {
    jobId: 'letters-1', attemptId: ATTEMPT, parentJobId: 'lead-1', agentId: 'sorter', projectId: 'proj_letters', text: SECRET,
    harness: 'codex', harness_options: { model: 'gpt-5' }, repoUrl: `file://${repo}`, workspacePath: path.join(process.env.WORKSPACE_ROOT!, 'attempt'), ...(log ? { log } : {}), ...extra,
  } as unknown as HarnessInvocation;
  const result: HarnessResult = await service.execute(invocation);
  return { result, rows, sent, workspaceLeft: fs.existsSync(invocation.workspacePath) };
}

describe('hints.log: lifecycle in the agent runtime', () => {
  it('without the setting, keeps everything as before', async () => {
    const { result, rows, sent, workspaceLeft } = await run(undefined, 0);
    expect(result).toMatchObject({ success: true, exitCode: 0, resultText: expect.stringContaining(SECRET),
      resultJson: { eve: { status: 'success', summary: SECRET } } });
    for (const type of ['event', 'parse_error', 'system_error']) {
      expect(JSON.stringify(rows.filter((row) => row.type === type))).toContain(SECRET);
    }
    expect(JSON.stringify(sent)).toContain(SECRET);
    expect(workspaceLeft).toBe(true);
  });

  it.each([0, 1])('with it, keeps outcome, usage and tool names and no content (exit %i)', async (exitCode) => {
    const { result, rows, sent, workspaceLeft } = await run('lifecycle', exitCode);
    expect(JSON.stringify([result, rows, sent, printed])).not.toContain(SECRET);
    expect(result).toEqual({
      attemptId: ATTEMPT, success: exitCode === 0, exitCode, resultJson: { eve: { status: 'success' } },
      durationMs: expect.any(Number), tokenInput: expect.any(Number), tokenOutput: expect.any(Number),
      ...(exitCode === 0 ? {} : { error: 'rate_limited: The model provider limited the request rate' }),
    });
    expect(result.tokenInput).toBeGreaterThan(0);
    expect(rows.find((row) => row.type === 'llm.call')?.content).toMatchObject({ model: 'gpt-5', usage: { input_tokens: 11, output_tokens: 7 } });
    expect(rows.filter((row) => row.type === 'event').map((row) => row.content.tool).filter(Boolean)).toEqual(['Read']);
    expect(rows.find((row) => row.type === 'lifecycle_harness_end')?.content).toMatchObject({ success: exitCode === 0, duration_ms: expect.any(Number) });
    expect(workspaceLeft).toBe(false);
  });

  it('records a failed toolchain by its code, and its error text only without the setting', async () => {
    const recorded = async (log?: 'lifecycle') => {
      const { result, rows, sent } = await run(log, 0, { toolchains: ['python'] });
      expect(result.success).toBe(false);
      return JSON.stringify([rows, sent]);
    };
    expect(await recorded()).toContain(SECRET);
    const kept = await recorded('lifecycle');
    expect(kept).toContain('"error_code":"toolchain_unavailable"');
    expect(kept).not.toContain(SECRET);
  });

  it('records its git work without the refs and ids, which it keeps without the setting', async () => {
    const recorded = async (log?: 'lifecycle') => {
      const { sent } = await run(log, 0, { git: { ref: 'main', commit: 'never' } });
      const update = sent.find((entry) => /git_json/.test(String((entry as unknown[])[0]))) as unknown[] | undefined;
      return update?.[1];
    };
    expect(await recorded('lifecycle')).toEqual({ ref_source: 'explicit', pushed: false });
    expect(printed.join()).not.toContain('resolved_sha');
    expect(await recorded()).toMatchObject({ resolved_ref: 'main', resolved_sha: expect.stringMatching(/^[0-9a-f]{40}$/) });
  });
});
