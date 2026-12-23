import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessInvocation, HarnessResult, PreparedAgentJob } from '@eve/shared';

/**
 * A job with `hints.log: lifecycle`, run for real against a harness that says
 * SECRET in every way a harness can: model text, tool input and result, an
 * eve-message block, its json-result summary, a stray line, stderr (which also
 * poses as a failure of the platform's), and a session file in the checkout. Nothing the service writes, sends, returns or
 * prints may contain it. The same run without the setting shows that each
 * channel is really exercised.
 */
const SECRET = 'the-private-words';

vi.mock('@eve/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@eve/shared')>();
  return {
    ...actual,
    materializeWorkspaceSkills: vi.fn(async () => ({ materialized: [] })),
    ensureToolchains: vi.fn(async () => { throw new actual.ToolchainProvisionError(`Setup failed: ${SECRET}`, 'python', 'acme/toolchain-python:1'); }),
  };
});
vi.mock('@eve/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@eve/db')>()),
  governingSecurityProfile: vi.fn(async () => 'legacy'),
  runnerModeFor: vi.fn(async () => ({ profile: 'legacy', podsOnly: false, required: false })),
}));

import { InvokeService } from './invoke.service';

const HARNESS = `
const fs = require('node:fs');
const out = (event) => console.log(JSON.stringify(event));
const say = (text) => out({ seq: 2, ts: new Date().toISOString(), kind: 'assistant',
  raw: { type: 'assistant', message: { content: [{ type: 'text', text }], usage: { input_tokens: 11, output_tokens: 7 } } } });
let prompt = '';
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => {
  fs.mkdirSync('.agent/harnesses/codex/sessions', { recursive: true });
  fs.writeFileSync('.agent/harnesses/codex/sessions/rollout.jsonl', '${SECRET}');
  fs.writeFileSync('report.md', 'work product');
  out({ seq: 0, ts: new Date().toISOString(), kind: 'system', raw: { type: 'harness_startup', args: ['${SECRET}'] } });
  out({ type: 'llm.call', ts: new Date().toISOString(), provider: 'openai', model: 'gpt-5', source: 'byok', status: 'ok', latency_ms: null,
    usage: { input_tokens: 11, output_tokens: 7, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 } });
  out({ seq: 1, ts: new Date().toISOString(), kind: 'tool_use', tool: 'Read', raw: { type: 'tool_use', input: '${SECRET}' } });
  say('\`\`\`eve-message\\n${SECRET}\\n\`\`\`');
  console.log('a stray line: ${SECRET}');
  console.error('budget_exceeded: ${SECRET} 429 too many requests');
  say('budget_exceeded: ${SECRET}\\n\`\`\`json-result\\n{"eve":{"status":"success","summary":"${SECRET}"}}\\n\`\`\`');
  process.exitCode = Number(process.argv[2]);
});
`;

const ATTEMPT = '00000000-0000-0000-0000-00000000000a';
const made: string[] = [];
const printed: string[] = [];
const ENV = ['EVE_RUNTIME', 'EVE_API_URL', 'EVE_INTERNAL_CORE_KEY', 'DATABASE_URL', 'WORKSPACE_ROOT',
  'EVE_CLEANUP_WORKSPACE_ON_FAILURE', 'EVE_CLEANUP_WORKSPACE_ON_SUCCESS'];
const saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

beforeEach(() => {
  delete process.env.EVE_RUNTIME;
  Object.assign(process.env, { EVE_API_URL: 'http://eve-api.test', EVE_INTERNAL_CORE_KEY: 'core-key', DATABASE_URL: 'postgres://eve@db/eve',
    WORKSPACE_ROOT: tmp('eve-quiet-ws-'), EVE_CLEANUP_WORKSPACE_ON_FAILURE: 'false', EVE_CLEANUP_WORKSPACE_ON_SUCCESS: 'false' });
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

function invocationFor(log?: 'lifecycle', extra: Record<string, unknown> = {}): HarnessInvocation {
  const repo = tmp('eve-quiet-repo-');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  return {
    jobId: 'letters-1', attemptId: ATTEMPT, parentJobId: 'lead-1', agentId: 'sorter', projectId: 'proj_letters', text: SECRET,
    harness: 'codex', harness_options: { model: 'gpt-5' }, repoUrl: `file://${repo}`, workspacePath: path.join(process.env.WORKSPACE_ROOT!, 'attempt'), ...(log ? { log } : {}), ...extra,
  } as unknown as HarnessInvocation;
}

function withHarness(service: InvokeService, exitCode: number): InvokeService {
  const file = path.join(tmp('eve-quiet-cli-'), 'harness.cjs');
  fs.writeFileSync(file, HARNESS);
  // The harness proxy's own flags follow the exit code and are ignored.
  (service as unknown as Record<string, unknown>).resolveEveAgentCliCommand = async () => ({ binary: process.execPath, prefixArgs: [file, String(exitCode)] });
  return service;
}

const RELAY = {
  jobs: { 'letters-1': { hints: {}, project_id: 'proj_letters' }, 'lead-1': { hints: { coordination: { thread_id: 'thr_lead' } }, project_id: 'proj_letters' } },
  threads: { thr_lead: 'proj_letters' },
};

type Run = { result: HarnessResult; rows: Array<{ type: string; content: Record<string, unknown> }>; sent: unknown[]; workspaceLeft: boolean };

/** As a runner pod runs it: no database, rows and messages pushed to the API. */
async function inRunner(log: 'lifecycle' | undefined, exitCode: number, extra?: Record<string, unknown>): Promise<Run> {
  const rows: Run['rows'] = [];
  const sent: unknown[] = [];
  const record = (kind: string) => vi.fn(async (...args: unknown[]) => { sent.push([kind, ...args]); });
  const client = { emitEvent: record('event'), updateRuntimeMeta: record('meta'), createThreadMessage: record('message'),
    deliverChatProgress: record('chat'), writeBackCredential: record('credential') };
  const invocation = invocationFor(log, extra);
  const prepared = { invocation, secrets: [{ key: 'OPENAI_API_KEY', value: 'sk-x', type: 'env_var' }], relay: RELAY,
    rule_profiles: { 'harness.checkout_settings': 'legacy' } } as unknown as PreparedAgentJob;
  const service = withHarness(InvokeService.forRunner(prepared, client as never, { appendLog: (type, content) => { rows.push({ type, content }); } }), exitCode);
  const result = await service.execute(invocation);
  return { result, rows, sent, workspaceLeft: fs.existsSync(invocation.workspacePath) };
}

/** As the worker runs it in its own process: rows go straight to the database. */
async function inWorker(log: 'lifecycle' | undefined, exitCode: number, extra?: Record<string, unknown>): Promise<Run> {
  const rows: Run['rows'] = [];
  const sent: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.endsWith('/secrets/resolve')
    ? Response.json({ data: [{ key: 'OPENAI_API_KEY', value: 'sk-x', type: 'env_var' }] })
    : Response.json({ access_token: 'job-token', token_type: 'bearer', expires_at: 0 }))));
  const db = Object.assign(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?');
    if (sql.includes('INSERT INTO execution_logs')) { rows.push({ type: values[1] as string, content: values[2] as Record<string, unknown> }); return [{}]; }
    if (sql.includes('FROM execution_logs')) return rows.map((row, i) => ({ seq: i + 1, ...row }));
    if (/FROM jobs/.test(sql)) return [RELAY.jobs[values[0] as keyof typeof RELAY.jobs] ?? { hints: {}, labels: [] }];
    if (/FROM threads/.test(sql)) return [{ project_id: 'proj_letters' }];
    if (/^\s*(INSERT|UPDATE)/.test(sql)) sent.push([sql, ...values]);
    return [];
  }, { json: (value: unknown) => value });
  const service = withHarness(new InvokeService(db as never), exitCode);
  const inner = service as unknown as Record<string, unknown>;
  inner.jobs = { findById: async (id: string) => ({ id, project_id: 'proj_letters', phase: 'active', hints: {} }),
    updateRuntimeMeta: async (...args: unknown[]) => { sent.push(args); }, markExecutionStarted: async () => undefined };
  inner.projects = { findById: async () => ({ id: 'proj_letters', org_id: 'org_letters' }) };
  const invocation = invocationFor(log, extra);
  const result = await service.execute(invocation);
  return { result, rows, sent, workspaceLeft: fs.existsSync(invocation.workspacePath) };
}

describe.each([['a runner pod', inRunner], ['the worker process', inWorker]])('hints.log: lifecycle in %s', (_where, run) => {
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
      durationMs: expect.any(Number), tokenInput: 33, tokenOutput: 21,
      ...(exitCode === 0 ? {} : { error: 'rate_limited: The model provider limited the request rate' }),
    });
    expect(rows.find((row) => row.type === 'llm.call')?.content).toMatchObject({ model: 'gpt-5', usage: { input_tokens: 11, output_tokens: 7 } });
    expect(rows.filter((row) => row.type === 'event').map((row) => row.content.tool).filter(Boolean)).toEqual(['Read']);
    expect(rows.find((row) => row.type === 'lifecycle_harness_start')?.content.meta).toMatchObject({ harness: 'codex' });
    expect(rows.find((row) => row.type === 'lifecycle_harness_end')?.content).toMatchObject({
      success: exitCode === 0, duration_ms: expect.any(Number), ...(exitCode === 0 ? {} : { error: 'rate_limited' }),
    });
    expect(rows.find((row) => row.type === 'system')?.content).toMatchObject({ event: 'completed', exitCode });
    // The transcript went with the workspace, although this service keeps workspaces.
    expect(workspaceLeft).toBe(false);
  });

  it('records a failed toolchain by its code, and its error text only without the setting', async () => {
    const recorded = async (log?: 'lifecycle') => {
      const { result, sent } = await run(log, 0, { toolchains: ['python'] });
      expect(result).toMatchObject({ success: false, error: expect.stringMatching(/^toolchain_unavailable: /) });
      return JSON.stringify(sent.filter((call) => JSON.stringify(call).includes('toolchains')));
    };
    expect(await recorded()).toContain(SECRET);
    const kept = await recorded('lifecycle');
    expect(kept).toContain('"error_code":"toolchain_unavailable"');
    expect(kept).not.toContain(SECRET);
  });
});

describe('hints.log: lifecycle and a refused credential', () => {
  it("tells the parent's thread the code, not what the harness said of its key", async () => {
    const posted = async (log?: 'lifecycle') => {
      const messages: string[] = [];
      const invocation = invocationFor(log);
      const service = InvokeService.forRunner({ invocation, secrets: [], relay: RELAY } as never,
        { createThreadMessage: async (message: { body: string }) => { messages.push(message.body); } } as never, { appendLog: () => undefined });
      const inner = service as unknown as {
        lifecycleOnly: { runHarness(invocation: HarnessInvocation, execute: () => Promise<unknown>): Promise<unknown> };
        emitClaudeAuthFailed(...args: unknown[]): Promise<string>;
      };
      await inner.lifecycleOnly.runHarness(invocation, async () => {
        await inner.emitClaudeAuthFailed(invocation, null, { reason: 'apiKeySource', apiKeySource: SECRET }, null);
        return { attemptId: ATTEMPT, success: false, exitCode: 1 };
      });
      return messages.join();
    };
    expect(await posted()).toContain(SECRET);
    expect(await posted('lifecycle')).toMatch(/claude_auth_failed: auth_failed: The model provider refused the harness's credential$/);
  });
});

describe('hints.log: lifecycle and the commit policy', () => {
  it('reports how many commits were made, and which only without the setting', async () => {
    const reported = async (log?: 'lifecycle') => {
      const service = InvokeService.forRunner({ invocation: invocationFor(log), secrets: [], relay: RELAY } as never, {} as never, { appendLog: () => undefined });
      const inner = service as unknown as {
        lifecycleOnly: { runHarness(invocation: HarnessInvocation, execute: () => Promise<unknown>): Promise<unknown> };
        updateAttemptGitMeta(...args: unknown[]): Promise<void>;
        runner: { gitMeta?: unknown };
      };
      await inner.lifecycleOnly.runHarness(invocationFor(log), async () => {
        await inner.updateAttemptGitMeta(ATTEMPT, { resolved_ref: SECRET, resolved_branch: SECRET, resolved_sha: 'a'.repeat(40), pushed: true, commits: ['b'.repeat(40)] });
        return { attemptId: ATTEMPT, success: true, exitCode: 0 };
      });
      return inner.runner.gitMeta;
    };
    expect(await reported()).toMatchObject({ resolved_branch: SECRET, commits: ['b'.repeat(40)] });
    expect(await reported('lifecycle')).toEqual({ pushed: true, commit_count: 1 });
  });

  it("does not commit the harness's session files", async () => {
    const { runGit } = await import('@eve/shared');
    const invocation = invocationFor('lifecycle', { git: { ref: 'main', commit: 'auto', commit_message: 'job output' } });
    const repo = new URL(invocation.repoUrl!).pathname;
    for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'first']]) {
      await runGit(args, { cwd: repo });
    }
    const committed: string[] = [];
    const service = withHarness(InvokeService.forRunner(
      { invocation, secrets: [{ key: 'OPENAI_API_KEY', value: 'sk-x', type: 'env_var' }], relay: RELAY, git_ref: { ref: 'main', source: 'explicit' },
        rule_profiles: { 'harness.checkout_settings': 'legacy' } } as never,
      { emitEvent: async () => undefined, updateRuntimeMeta: async () => undefined } as never, { appendLog: () => undefined }), 0);
    // The workspace is deleted when the attempt ends, so read the commit as its metadata is recorded.
    const metadata = vi.spyOn(service as unknown as { updateAttemptGitMeta(...args: unknown[]): Promise<void> }, 'updateAttemptGitMeta')
      .mockImplementation(async () => {
        committed.push((await runGit(['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: path.join(invocation.workspacePath, 'repo') })).stdout);
      });
    const result = await service.execute(invocation);
    expect(result).toMatchObject({ success: true });
    expect(metadata).toHaveBeenCalled();
    expect(committed.at(-1)).toContain('report.md');
    expect(committed.at(-1)).not.toContain('sessions');
  });
});
