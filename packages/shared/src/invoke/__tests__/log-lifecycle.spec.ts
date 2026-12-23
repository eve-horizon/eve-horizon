import { describe, expect, it, vi } from 'vitest';
import type { HarnessInvocation, HarnessResult } from '../../types/harness.js';
import { JOB_CANCELLED } from '../job-cancellation.js';
import { extractResults } from '../result-extraction.js';
import {
  LifecycleOnlyAttempts,
  keepsLifecycleOnly,
  lifecycleLogEntry,
  lifecycleResult,
  lifecycleRunnerReport,
} from '../log-lifecycle.js';

/**
 * A job with `hints.log: lifecycle` keeps when it ran, how it ended and what
 * it cost. SECRET stands for anything it read or wrote; no kept row, result or
 * error may contain it, whatever shape it arrives in.
 */
const SECRET = 'the private words';
const clean = (value: unknown) => expect(JSON.stringify(value) ?? '').not.toContain('private');

const ts = '2026-01-02T03:04:05.678Z';
const event = (raw: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ seq: 4, ts, kind: 'system', raw, ...extra });

const assistant = event({
  type: 'assistant',
  message: { content: [{ type: 'text', text: SECRET }, { type: 'tool_use', name: 'Read', input: { file_path: `/${SECRET}` } }] },
}, { kind: 'tool_use', tool: 'Read' });

const attemptId = '00000000-0000-0000-0000-00000000000a';
const invocation = (log?: 'lifecycle') => ({ attemptId, jobId: 'shop-1', ...(log ? { log } : {}) }) as unknown as HarnessInvocation;

describe('keepsLifecycleOnly', () => {
  it('is on for the setting and for any other value a job carries, and off without one', () => {
    expect(keepsLifecycleOnly({ log: 'lifecycle' })).toBe(true);
    expect(keepsLifecycleOnly({ log: 'verbose' })).toBe(true);
    expect(keepsLifecycleOnly({ log: false })).toBe(true);
    for (const off of [{}, { log: null }, null, undefined, { max_tokens: 5 }]) expect(keepsLifecycleOnly(off)).toBe(false);
  });
});

describe('lifecycleLogEntry', () => {
  it("keeps a harness event's order, time, kind and tool name", () => {
    expect(lifecycleLogEntry('event', assistant)).toEqual({
      type: 'event', content: { seq: 4, ts, kind: 'tool_use', tool: 'Read', raw: {} },
    });
  });

  it('keeps no content from any harness event or stream row', () => {
    const rows: Array<[string, Record<string, unknown>]> = [
      ['event', assistant],
      ['event', event({ type: 'user', message: { content: [{ type: 'tool_result', content: SECRET }] } })],
      ['event', event({ type: 'result', is_error: true, result: SECRET }, { error: SECRET })],
      ['event', event({ type: 'harness_startup', args: ['-p', SECRET], command_line: `x ${SECRET}` })],
      ['event', event({ type: 'stderr', content: SECRET })],
      ['event', event({ type: 'parse_error', content: SECRET, error: SECRET })],
      ['event', event({ type: 'item.completed', item: { type: 'agent_message', text: SECRET } }, { kind: 'assistant' })],
      ['event', event({ type: 'item.completed', item: { type: 'command_execution', command: SECRET, aggregated_output: SECRET } })],
      ['event', event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: SECRET } })],
      ['event', event({}, { tool: SECRET, kind: SECRET, hitl: SECRET, ts: SECRET, seq: SECRET, [SECRET]: SECRET })],
      ['parse_error', { content: SECRET, error: `Unexpected token in ${SECRET}` }],
      ['system_error', { content: SECRET }],
      ['spawn_error', { error: SECRET }],
      ['output', { stream: 'stdout', text: SECRET, timestamp: ts }],
      ['status', { message: `Running script: echo ${SECRET}`, timestamp: ts }],
      ['error', { message: SECRET, code: SECRET, exit_code: 1, duration_ms: 5, timestamp: ts }],
      ['warning', { message: SECRET, stream: 'stdout' }],
      ['llm.call', { type: 'llm.call', provider: SECRET, model: SECRET, prompt: SECRET, usage: { input_tokens: 1, note: SECRET }, meta: { x: SECRET } }],
      ['lifecycle_hook_end', { ts, phase: 'hook', action: 'end', success: false, error: SECRET, note: SECRET, meta: { hook_name: SECRET, message: SECRET, any: { deep: SECRET } } }],
      ['claude_auth_failed', { event: 'claude_auth_failed', reason: SECRET, probable_cause: SECRET }],
      ['budget.summary', { trigger: SECRET, reason: SECRET, currency: SECRET, total_tokens: 4 }],
    ];
    for (const [type, content] of rows) {
      const entry = lifecycleLogEntry(type, content);
      expect(entry.type).toBe(type);
      clean(entry);
    }
  });

  it('drops the content and the type of a row it does not know', () => {
    for (const type of [SECRET, 'message', 'constructor', '__proto__', 'lifecycle_other_end']) {
      expect(lifecycleLogEntry(type, { text: SECRET, kind: 'assistant' })).toEqual({ type: 'event', content: {} });
    }
    for (const content of [SECRET, null, [SECRET], 7]) expect(lifecycleLogEntry('event', content)).toEqual({ type: 'event', content: {} });
  });

  it('keeps usage, model and cost whole', () => {
    const call = {
      type: 'llm.call', ts, provider: 'anthropic', model: 'claude-opus-4-1@20250805', source: 'byok', status: 'ok', latency_ms: null,
      usage: { input_tokens: 10, output_tokens: 20, cache_read_tokens: 30, cache_write_tokens: 40, reasoning_tokens: 50 },
      meta: { attempt_id: attemptId, job_id: 'shop-1' },
    };
    expect(lifecycleLogEntry('llm.call', call)).toEqual({ type: 'llm.call', content: call });
    const budget = {
      trigger: 'final', max_tokens: 100, max_cost: { currency: 'usd', amount: 5 }, currency: 'usd', estimated_total: '0.123456',
      estimated_byok_total: '0.120000', estimated_billed_total: '0.003456', total_tokens: 150, weighted_tokens: 90,
      cache_read_tokens: 30, cache_read_token_weight: 0.1, cache_read_tokens_excluded: 27,
    };
    expect(lifecycleLogEntry('budget.summary', budget)).toEqual({ type: 'budget.summary', content: budget });
    expect(lifecycleLogEntry('budget.exceeded', { ...budget, reason: 'max_cost exceeded' }).content.reason).toBe('max_cost exceeded');
  });

  it('keeps the rows receipts and watchdogs read', () => {
    const start = { ts, phase: 'harness', action: 'start', meta: { harness: 'claude', permission: 'yolo', model: 'claude-opus-4-6[1m]', harness_options: { variant: 'fast' } } };
    expect(lifecycleLogEntry('lifecycle_harness_start', start)).toEqual({ type: 'lifecycle_harness_start', content: start });
    const end = { ts, phase: 'workspace', action: 'end', duration_ms: 812, success: true, meta: { had_repo_path: false } };
    expect(lifecycleLogEntry('lifecycle_workspace_end', end)).toEqual({ type: 'lifecycle_workspace_end', content: end });
    const completed = { event: 'completed', exitCode: 0, durationMs: 90 };
    expect(lifecycleLogEntry('system', completed)).toEqual({ type: 'system', content: completed });
    const auth = { event: 'claude_auth_selected', harness: 'claude', source: 'secret', secret_key: 'ANTHROPIC_API_KEY', scope_type: 'org', scope_id: 'org_acme' };
    expect(lifecycleLogEntry('claude_auth_selected', { ...auth, home: '/tmp/x y' })).toEqual({ type: 'claude_auth_selected', content: auth });
  });

  it('names a failed phase by a code', () => {
    const failed = (phase: string, error: string) =>
      lifecycleLogEntry(`lifecycle_${phase}_end`, { ts, phase, action: 'end', success: false, error, meta: {} }).content.error;
    expect(failed('hook', SECRET)).toBe('hook_failed');
    expect(failed('workspace', SECRET)).toBe('workspace_failed');
    expect(failed('harness', SECRET)).toBe('harness_failed');
    expect(failed('harness', 'BUDGET_EXCEEDED: max_cost exceeded')).toBe('budget_exceeded');
  });

  it('changes nothing when applied again', () => {
    const rows = [
      lifecycleLogEntry('event', { ...assistant, error: SECRET }, 'rate_limited'),
      lifecycleLogEntry('spawn_error', { error: SECRET }),
      lifecycleLogEntry('lifecycle_hook_end', { ts, phase: 'hook', action: 'end', error: SECRET, meta: {} }),
      lifecycleLogEntry('error', { code: 'script_timeout', message: SECRET, exit_code: 124 }),
      lifecycleLogEntry('unknown', { text: SECRET }),
    ];
    for (const row of rows) expect(lifecycleLogEntry(row.type, row.content)).toEqual(row);
  });
});

describe('lifecycleResult', () => {
  const full: HarnessResult = {
    attemptId: attemptId as HarnessResult['attemptId'], success: true, exitCode: 0, durationMs: 1200, tokenInput: 11, tokenOutput: 22,
    resultText: SECRET, resultJson: { eve: { status: 'success', summary: SECRET, wait: { wake_on: [SECRET] } }, [SECRET]: SECRET },
  };

  it('keeps the outcome, usage and json-result status', () => {
    expect(lifecycleResult(full)).toEqual({
      attemptId, success: true, exitCode: 0, durationMs: 1200, tokenInput: 11, tokenOutput: 22, resultJson: { eve: { status: 'success' } },
    });
  });

  it('keeps every status the platform acts on, and what a waiting job wakes on', () => {
    for (const status of ['success', 'failed', 'prepared', 'Waiting']) {
      expect(lifecycleResult({ ...full, resultJson: { eve: { status } } }).resultJson).toEqual({ eve: { status: status.toLowerCase() } });
    }
    expect(lifecycleResult({ ...full, resultJson: { eve: { status: 'waiting', wait: { wake_on: ['child.done', SECRET] } } } }).resultJson)
      .toEqual({ eve: { status: 'waiting', wait: { wake_on: ['child.done'] } } });
    for (const resultJson of [{ eve: { status: SECRET } }, { eve: SECRET }, { answer: SECRET }, undefined] as never[]) {
      expect(lifecycleResult({ ...full, resultJson })).not.toHaveProperty('resultJson');
    }
  });

  it('reduces an error to a code and fixed words', () => {
    const error = (text: string) => lifecycleResult({ ...full, success: false, exitCode: 1, error: text }).error;
    expect(error(SECRET)).toBe('job_failed: The job failed');
    expect(error(JOB_CANCELLED)).toBe(JOB_CANCELLED);
    expect(error(`BUDGET_EXCEEDED: max_tokens exceeded ${SECRET}`)).toMatch(/^budget_exceeded: /);
    expect(error(`toolchain_unavailable: browser setup failed: ${SECRET}`)).toMatch(/^toolchain_unavailable: /);
    expect(error('Runner pod ended without a result')).toMatch(/^runner_lost: /);
    expect(error('Runner timed out after 1800000ms')).toMatch(/^runner_timeout: /);
    expect(error('on-clone hook failed')).toMatch(/^hook_failed: /);
    expect(error(`Workspace prep failed: ${SECRET}`)).toMatch(/^workspace_failed: /);
    expect(error(`Git command failed: git push origin HEAD\n${SECRET}`)).toMatch(/^git_policy_failed: /);
    clean(error(`BUDGET_EXCEEDED: ${SECRET}`));
    const once = error(`Repo prep failed: ${SECRET}`)!;
    expect(error(once)).toBe(once);
  });
});

describe('lifecycleRunnerReport', () => {
  it("keeps a runner report's outcome, usage and git metadata", () => {
    const report = lifecycleRunnerReport({
      success: false, exit_code: 124, error: SECRET, error_code: 'script_timeout', result_text: SECRET, stdout: SECRET, stderr: SECRET,
      result_json: { stdout: SECRET, stderr: SECRET, exit_code: 124, error_code: 'script_timeout' }, duration_ms: 9, token_input: 1, token_output: 2,
      git: { resolved_ref: 'refs/heads/main', resolved_sha: 'abc123', pushed: false, commits: ['def456', SECRET] },
      [SECRET]: SECRET,
    } as never);
    expect(report).toEqual({
      success: false, exit_code: 124, error: 'job_failed: The job failed', error_code: 'script_timeout',
      result_json: { exit_code: 124, error_code: 'script_timeout' }, duration_ms: 9, token_input: 1, token_output: 2,
      git: { resolved_ref: 'refs/heads/main', resolved_sha: 'abc123', pushed: false, commits: ['def456'] },
    });
  });
});

describe('LifecycleOnlyAttempts', () => {
  function attemptLog() {
    const written: Array<{ attemptId: string; type: string; content: Record<string, unknown> }> = [];
    const attempts = new LifecycleOnlyAttempts();
    const logs = attempts.guard({
      appendLog: vi.fn(async (id: string, type: string, content: Record<string, unknown>) => { written.push({ attemptId: id, type, content }); }),
      listLogs: vi.fn(async (_attemptId: string, _afterSeq?: number): Promise<unknown> => written),
    });
    return { attempts, logs, written };
  }

  const harnessRun = (logs: ReturnType<typeof attemptLog>['logs'], raws: Array<Record<string, unknown>>, exitCode: number) => async (): Promise<HarnessResult> => {
    await logs.appendLog(attemptId, 'lifecycle_harness_start', { ts, phase: 'harness', action: 'start', meta: { harness: 'claude' } });
    for (const raw of raws) await logs.appendLog(attemptId, 'event', event(raw));
    const { resultText, resultJson, errorMessage, tokenInput, tokenOutput } = extractResults(await logs.listLogs(attemptId) as never);
    return { attemptId: attemptId as never, success: exitCode === 0, exitCode, resultText, resultJson, tokenInput, tokenOutput,
      ...(exitCode === 0 ? {} : { error: errorMessage ?? `Process exited with code ${exitCode}` }) };
  };

  it('passes everything through untouched for a job without the setting', async () => {
    const { attempts, logs, written } = attemptLog();
    const raw = { type: 'assistant', message: { content: [{ type: 'text', text: SECRET }] } };
    const content = event(raw);
    const result = await attempts.runHarness(invocation(), async () => {
      await logs.appendLog(attemptId, 'event', content);
      return { attemptId: attemptId as never, success: false, exitCode: 1, resultText: SECRET, error: SECRET };
    });
    expect(written[0].content).toBe(content);
    expect(result).toEqual({ attemptId, success: false, exitCode: 1, resultText: SECRET, error: SECRET });
    expect(attempts.failureText(attemptId, SECRET)).toBe(SECRET);
    await expect(attempts.runHarness(invocation(), async () => { throw new Error(SECRET); })).rejects.toThrow(SECRET);
  });

  it('writes filtered rows and still reads the status and usage from the full ones', async () => {
    const { attempts, logs, written } = attemptLog();
    const text = `${SECRET}\n\`\`\`json-result\n{"eve":{"status":"failed","summary":"${SECRET}"}}\n\`\`\``;
    const result = await attempts.runHarness(invocation('lifecycle'), harnessRun(logs, [
      { type: 'assistant', message: { content: [{ type: 'text', text }], usage: { input_tokens: 7, output_tokens: 3 } } },
    ], 0));
    expect(result).toEqual({ attemptId, success: true, exitCode: 0, tokenInput: 7, tokenOutput: 3, resultJson: { eve: { status: 'failed' } } });
    expect(written).toHaveLength(2);
    clean(written);
  });

  it('names a harness failure from its error channel, never from what the model said', async () => {
    const failure = async (raws: Array<Record<string, unknown>>) => {
      const { attempts, logs, written } = attemptLog();
      const result = await attempts.runHarness(invocation('lifecycle'), harnessRun(logs, raws, 1));
      clean([result, written]);
      return result.error;
    };
    expect(await failure([{ type: 'stderr', content: `${SECRET}: 429 too many requests` }])).toMatch(/^rate_limited: /);
    expect(await failure([{ type: 'result', is_error: true, result: `API Error: 529 overloaded ${SECRET}` }])).toMatch(/^provider_overloaded: /);
    expect(await failure([{ type: 'result', is_error: true, result: 'Invalid API key' }])).toMatch(/^auth_failed: /);
    expect(await failure([{ type: 'result', is_error: true, subtype: 'error_max_turns' }])).toMatch(/^turn_limit: /);
    expect(await failure([{ type: 'assistant', message: { content: [{ type: 'text', text: `rate limit ${SECRET}` }] } }])).toMatch(/^harness_failed: /);
    expect(await failure([])).toMatch(/^harness_failed: /);
  });

  it('keeps filtering a row that arrives after the result', async () => {
    const { attempts, logs, written } = attemptLog();
    await attempts.runHarness(invocation('lifecycle'), harnessRun(logs, [], 0));
    await logs.appendLog(attemptId, 'spawn_error', { error: SECRET });
    await logs.appendLog(attemptId, 'system_error', { content: SECRET });
    expect(written.slice(-2).map((row) => row.content)).toEqual([{ error: 'spawn_failed' }, {}]);
    clean(attempts.failureText(attemptId, SECRET));
  });

  it('throws a code, not the original message', async () => {
    const { attempts } = attemptLog();
    await expect(attempts.runHarness(invocation('lifecycle'), async () => { throw new Error(SECRET); })).rejects.toThrow(/^job_failed: The job failed$/);
  });

  it('filters one attempt and leaves another in the same process alone', async () => {
    const { attempts, logs, written } = attemptLog();
    await attempts.runHarness(invocation('lifecycle'), harnessRun(logs, [], 0));
    await logs.appendLog('other-attempt', 'event', { raw: { text: SECRET } });
    expect(written.at(-1)).toEqual({ attemptId: 'other-attempt', type: 'event', content: { raw: { text: SECRET } } });
  });
});
