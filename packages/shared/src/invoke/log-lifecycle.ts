/**
 * `hints.log: lifecycle`: a job that handles private content.
 *
 * Such a job keeps its lifecycle, usage and cost, and nothing it read or
 * wrote. The setting comes from the workflow's `hints` in the synced manifest,
 * is stored on the job, and travels on the invocation. Every process that runs
 * a harness or a script applies it here, before a log row, a result or an
 * error leaves the process; the API and the orchestrator apply it again to
 * what they receive.
 *
 * Everything below names what is kept. A row type, a field or a value that is
 * not named is dropped, so a harness that changes its output format loses
 * detail and never leaks it.
 */

import type { HarnessInvocation, HarnessResult } from '../types/harness.js';
import type { RunnerResultReport } from './runner-protocol.js';
import type { LogEntry } from './types.js';
import { isAuthErrorMessage } from '../harnesses/auth-errors.js';
import { JOB_CANCELLED } from './job-cancellation.js';

/** The one value `hints.log` takes. Leave the hint out to keep full logs. */
export const LOG_LIFECYCLE = 'lifecycle' as const;

/**
 * Whether a job's stored hints ask for its lifecycle only. The manifest schema
 * accepts one value; should any other reach a job, it keeps less, not more.
 */
export function keepsLifecycleOnly(hints: unknown): boolean {
  const log = (hints as { log?: unknown } | null | undefined)?.log;
  return log !== undefined && log !== null;
}

// ---------------------------------------------------------------------------
// Failures: a fixed code and its fixed words
// ---------------------------------------------------------------------------

const FAILURES = {
  job_cancelled: JOB_CANCELLED.replace(/^job_cancelled: /, ''),
  budget_exceeded: 'The job went over its token or cost limit',
  toolchain_unavailable: 'A toolchain the job asked for could not be set up',
  missing_secret_override: 'env_overrides name a secret the job cannot resolve',
  secrets_unavailable: "The job's secrets could not be resolved",
  resource_hydration_failed: 'A required resource could not be fetched',
  workspace_failed: 'The workspace could not be prepared',
  hook_failed: 'A workspace hook failed',
  git_policy_failed: 'The commit or push policy failed',
  self_check_failed: 'The runner refused the job before it started',
  rule_refused: 'A security rule refused the job',
  runner_unavailable: 'No runner could be started or reached',
  runner_lost: 'The runner pod ended without a result',
  runner_timeout: 'The job ran past its time limit',
  script_timeout: 'The script ran past its time limit',
  script_failed: 'The script ended with an error',
  spawn_failed: 'The harness could not be started',
  auth_failed: "The model provider refused the harness's credential",
  quota_exceeded: "The model provider's usage or credit limit is used up",
  rate_limited: 'The model provider limited the request rate',
  provider_overloaded: 'The model provider was overloaded',
  context_too_long: "The conversation outgrew the model's context",
  model_unavailable: 'The model is unknown or not available to this credential',
  model_refused: 'The model declined to answer',
  turn_limit: 'The harness reached its turn limit',
  network_error: 'A network request failed',
  harness_failed: 'The harness ended with an error',
  job_failed: 'The job failed',
} as const;

export type LifecycleFailureCode = keyof typeof FAILURES;

export function isLifecycleFailureCode(value: unknown): value is LifecycleFailureCode {
  return typeof value === 'string' && Object.hasOwn(FAILURES, value);
}

const failureText = (code: LifecycleFailureCode): string => `${code}: ${FAILURES[code]}`;

/** Messages the platform itself writes, recognised by how they start. */
const PLATFORM_FAILURES: Array<[RegExp, LifecycleFailureCode]> = [
  [/^BUDGET_EXCEEDED\b/, 'budget_exceeded'],
  [/^Claude Code rejected the selected credential\b|^claude_auth_failed\b/, 'auth_failed'],
  [/^Secret resolution failed\b/, 'secrets_unavailable'],
  [/^Resource hydration failed\b/, 'resource_hydration_failed'],
  [/^(on-clone|post-clone|on-reuse|on-acquire) hook failed$/, 'hook_failed'],
  [/^(git\.(commit|push)=|Git command failed: git |Cannot push: )/, 'git_policy_failed'],
  [/^(Repo|Workspace) prep failed\b/, 'workspace_failed'],
  [/^(The runner (refused|could not record)|egress policy not enforced)\b/, 'self_check_failed'],
  [/^(isolation|harness|secrets|jobs|egress)\.[a-z_]+:|\(rule [a-z_.]+\)$/, 'rule_refused'],
  [/^(Runner not ready|Runner submit failed|The runner namespace|Kubernetes API|Failed to (reach the|invoke) worker|Worker (returned|rejected)|Agent runtime)\b/, 'runner_unavailable'],
  [/^Runner pod ended\b/, 'runner_lost'],
  [/^Runner timed out\b/, 'runner_timeout'],
  [/^(Failed to spawn|Harness spawn failed)\b/, 'spawn_failed'],
  [/^Job \S+ was cancelled\b/, 'job_cancelled'],
];

/** What a harness or its provider reports, on the channels that carry only errors. */
const HARNESS_FAILURES: Array<[RegExp, LifecycleFailureCode]> = [
  [/insufficient[_ ]?quota|credit balance|usage limit|limit reached|billing/i, 'quota_exceeded'],
  [/rate[-_ ]?limit|too many requests|\b429\b/i, 'rate_limited'],
  [/overloaded|\b529\b|\b503\b|service unavailable/i, 'provider_overloaded'],
  [/context[-_ ]?(length|window)|prompt is too long|maximum context/i, 'context_too_long'],
  [/model[-_ ]?not[-_ ]?found|unknown model|model .{0,80}(does not exist|not (available|supported))/i, 'model_unavailable'],
  [/\brefusal\b|usage policy|content[-_ ]policy/i, 'model_refused'],
  [/max[-_ ]?turns/i, 'turn_limit'],
  [/ECONN(REFUSED|RESET)|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|socket hang up/, 'network_error'],
];

/** The code for a message the platform wrote, or one already reduced to its code. */
function platformFailureCode(message: string): LifecycleFailureCode | null {
  const lead = /^([a-z_]+)(:|$)/.exec(message)?.[1];
  if (isLifecycleFailureCode(lead)) return lead;
  return PLATFORM_FAILURES.find(([pattern]) => pattern.test(message))?.[1] ?? null;
}

/** An error as it is kept: a code and its fixed words, never the original text. */
export function lifecycleFailure(message: string, fallback: LifecycleFailureCode = 'job_failed'): string {
  return failureText(platformFailureCode(message) ?? fallback);
}

function harnessFailureCode(text: string): LifecycleFailureCode | null {
  return HARNESS_FAILURES.find(([pattern]) => pattern.test(text))?.[1]
    ?? (isAuthErrorMessage(text) ? 'auth_failed' : null);
}

/** Text from the channels a harness uses for errors only: never the model's words. */
function harnessErrorText(entries: readonly LogEntry[]): string {
  const texts: unknown[] = [];
  for (const { type, content } of entries) {
    if (type === 'system_error') texts.push(content?.content);
    if (type === 'spawn_error') texts.push(content?.error);
    if (type !== 'event') continue;
    const raw = (content?.raw ?? {}) as Record<string, unknown>;
    texts.push(content?.error);
    if (raw.type === 'stderr') texts.push(raw.content);
    if (raw.type === 'result' && raw.is_error === true) texts.push(raw.subtype, raw.result);
    if (raw.type === 'error' || raw.type === 'turn.failed') texts.push(raw.message, (raw.error as { message?: unknown } | null)?.message);
  }
  return texts.filter((text) => typeof text === 'string').join('\n');
}

// ---------------------------------------------------------------------------
// What each kind of row keeps
// ---------------------------------------------------------------------------

/** Returns the value as it is kept, or undefined to drop it. */
type Keep = (value: unknown) => unknown;

const matching = (pattern: RegExp): Keep => (value) => (typeof value === 'string' && pattern.test(value) ? value : undefined);
const oneOf = (...values: string[]): Keep => (value) => (values.includes(value as string) ? value : undefined);
const number: Keep = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const flag: Keep = (value) => (typeof value === 'boolean' ? value : undefined);
/** A name the platform or a harness gives something (a tool, a provider, an id): one short word. */
const name = matching(/^[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,127}$/);
/** A model or image reference. */
const reference = matching(/^[A-Za-z0-9][A-Za-z0-9_.:/@+[\]-]{0,255}$/);
const time = matching(/^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:?\d\d)$/);
const amount: Keep = (value) => number(value) ?? matching(/^-?\d+(\.\d+)?$/)(value);
const failure: Keep = (value) => (typeof value === 'string' ? platformFailureCode(value) ?? undefined : undefined);

function fields(rules: Record<string, Keep>): (value: unknown) => Record<string, unknown> | undefined {
  return (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const kept: Record<string, unknown> = {};
    for (const [key, keep] of Object.entries(rules)) {
      if (!Object.hasOwn(value, key)) continue;
      const original = (value as Record<string, unknown>)[key];
      const result = original === null ? null : keep(original);
      if (result !== undefined) kept[key] = result;
    }
    return kept;
  };
}

/** A flat record of numbers, such as the stages of a pod's start. */
const numbers: Keep = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return Object.fromEntries(Object.entries(value).filter(([key, item]) => name(key) && number(item) !== undefined));
};

const USAGE = fields({
  input_tokens: number, output_tokens: number, cache_read_tokens: number, cache_write_tokens: number, reasoning_tokens: number,
});

const AUTH = {
  event: name, harness: name, selected: flag, source: name, secret_key: name, scope_type: name, scope_id: name,
  token_class: name, apiKeySource: name, credentials_materialized: flag, base_url_set: flag,
};

const HARNESS_OPTIONS = fields({ variant: name, model: reference, reasoning_effort: name });

const LIFECYCLE_META = fields({
  ...AUTH,
  kind: name, job_id: name, attempt_id: name, request_id: name,
  permission: name, variant: name, model: reference, reasoning: name, harness_options: HARNESS_OPTIONS,
  exit_code: number, count: number, elapsed_ms: number, pid: number, had_repo_path: flag, hook_name: name,
  runtime: name, backend: name, runner_class: name, warm: flag, node: name, pod_name: name, namespace: name, stage: name,
  ready_ms: number, total_ms: number, ms: numbers, at: time,
});

const LIFECYCLE = {
  ts: time, phase: oneOf('workspace', 'hook', 'secrets', 'services', 'harness', 'runner'), action: oneOf('start', 'end', 'log'),
  duration_ms: number, success: flag, error: failure, meta: LIFECYCLE_META,
};

const LIMIT = fields({ currency: name, amount });

const BUDGET = {
  trigger: oneOf('llm.call', 'timer', 'final', 'spawn_error'), reason: oneOf('max_tokens exceeded', 'max_cost exceeded'),
  max_tokens: number, max_cost: LIMIT, currency: name,
  estimated_total: amount, estimated_byok_total: amount, estimated_billed_total: amount,
  total_tokens: number, weighted_tokens: number, cache_read_tokens: number,
  cache_read_token_weight: number, cache_read_tokens_excluded: number,
};

/** The rows of a script step, and toolchain set-up. */
const STATUS = {
  kind: name, event_type: name, toolchain_event: name, toolchain: name, image: reference, error_code: failure, code: failure,
  timestamp: time, timeout_seconds: number, exit_code: number, duration_ms: number,
};

/** Every row type that is kept, with the fields that are. */
const ROWS: Record<string, Record<string, Keep>> = {
  // A harness event: that it happened, when, and the tool's name.
  event: {
    seq: number, ts: time, kind: oneOf('assistant', 'tool_use', 'tool_result', 'hitl', 'system', 'error'),
    tool: name, hitl: oneOf('permission', 'question', 'plan_approval'), error: failure,
  },
  'llm.call': {
    type: oneOf('llm.call'), ts: time, provider: name, model: reference, source: oneOf('byok', 'managed'), status: oneOf('ok', 'error'),
    latency_ms: number, usage: USAGE, meta: fields({ correlation_id: name, attempt_id: name, job_id: name }),
  },
  system: { event: oneOf('completed'), exitCode: number, durationMs: number },
  'budget.summary': BUDGET,
  'budget.exceeded': BUDGET,
  claude_auth_selected: AUTH,
  codex_auth_selected: AUTH,
  claude_auth_failed: AUTH,
  parse_error: {},
  system_error: {},
  spawn_error: { error: () => 'spawn_failed' },
  status: STATUS,
  warning: STATUS,
  error: STATUS,
  output: { stream: oneOf('stdout', 'stderr'), timestamp: time },
};

const LIFECYCLE_ROW = /^lifecycle_(workspace|hook|secrets|services|harness|runner)_(start|end|log)$/;

/** The code for a set-up phase that failed with words of its own. */
const PHASE_FAILURES: Record<string, LifecycleFailureCode> = {
  workspace: 'workspace_failed', hook: 'hook_failed', secrets: 'secrets_unavailable', services: 'job_failed', runner: 'job_failed',
};

/**
 * A log row without its content. A row of a type not named above is kept only
 * as an empty `event`, so that the job still shows signs of life.
 * `harnessFailure` is the code for an error only the harness can explain.
 */
export function lifecycleLogEntry(type: string, content: unknown, harnessFailure: LifecycleFailureCode = 'harness_failed'): LogEntry {
  const phase = LIFECYCLE_ROW.exec(type)?.[1];
  const rules = phase ? LIFECYCLE : Object.hasOwn(ROWS, type) ? ROWS[type] : undefined;
  if (!rules) return { type: 'event', content: {} };
  const kept = fields(rules)(content) ?? {};
  if ('error' in rules && !kept.error && (content as { error?: unknown } | null)?.error) {
    kept.error = PHASE_FAILURES[phase ?? ''] ?? harnessFailure;
  }
  // The renderers know a harness event by its `raw`; nothing of it is kept.
  if (type === 'event' && kept.kind) kept.raw = {};
  return { type, content: kept };
}

// ---------------------------------------------------------------------------
// What a result keeps
// ---------------------------------------------------------------------------

const STATUSES = ['waiting', 'success', 'failed', 'prepared'];
const WAKE_ON = ['child.done', 'children.all_done', 'thread.message'];

/**
 * The part of a `json-result` the platform acts on: `eve.status`, the
 * conditions a waiting job wakes on, and a script's exit and error codes.
 */
export function lifecycleResultJson(resultJson: unknown): Record<string, unknown> | undefined {
  const { eve, exit_code: exitCode, error_code: errorCode } = (resultJson ?? {}) as Record<string, unknown>;
  const { status, wait } = (eve ?? {}) as { status?: unknown; wait?: { wake_on?: unknown } | null };
  const known = typeof status === 'string' && STATUSES.includes(status.toLowerCase()) ? status.toLowerCase() : undefined;
  const wakeOn = Array.isArray(wait?.wake_on) ? wait.wake_on.filter((item) => WAKE_ON.includes(item)) : [];
  const kept = {
    ...(known ? { eve: { status: known, ...(wakeOn.length > 0 ? { wait: { wake_on: wakeOn } } : {}) } } : {}),
    ...(number(exitCode) !== undefined ? { exit_code: exitCode } : {}),
    ...(isLifecycleFailureCode(errorCode) ? { error_code: errorCode } : {}),
  };
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/** A harness result without the model's words: outcome, usage, `eve.status` and a failure code. */
export function lifecycleResult(result: HarnessResult, fallback?: LifecycleFailureCode): HarnessResult {
  const resultJson = lifecycleResultJson(result.resultJson);
  return {
    attemptId: result.attemptId,
    success: result.success,
    exitCode: result.exitCode,
    ...(result.error ? { error: lifecycleFailure(String(result.error), fallback) } : {}),
    ...(resultJson ? { resultJson } : {}),
    ...(number(result.durationMs) !== undefined ? { durationMs: result.durationMs } : {}),
    ...(number(result.tokenInput) !== undefined ? { tokenInput: result.tokenInput } : {}),
    ...(number(result.tokenOutput) !== undefined ? { tokenOutput: result.tokenOutput } : {}),
  };
}

const GIT = fields({
  resolved_ref: reference, resolved_sha: name, resolved_branch: reference,
  ref_source: oneOf('env_release', 'manifest', 'project_default', 'explicit'), pushed: flag,
  commits: (value) => (Array.isArray(value) ? value.filter((sha) => name(sha)) : undefined),
});

/** The same for what a runner pod reports. */
export function lifecycleRunnerReport(report: RunnerResultReport): RunnerResultReport {
  const resultJson = lifecycleResultJson(report.result_json);
  const git = GIT(report.git);
  return {
    success: report.success,
    exit_code: report.exit_code,
    ...(report.error ? { error: lifecycleFailure(String(report.error)) } : {}),
    ...(isLifecycleFailureCode(report.error_code) ? { error_code: report.error_code } : {}),
    ...(resultJson ? { result_json: resultJson } : {}),
    ...(number(report.duration_ms) !== undefined ? { duration_ms: report.duration_ms } : {}),
    ...(number(report.token_input) !== undefined ? { token_input: report.token_input } : {}),
    ...(number(report.token_output) !== undefined ? { token_output: report.token_output } : {}),
    ...(git ? { git } : {}),
  };
}

// ---------------------------------------------------------------------------
// In a process that runs jobs
// ---------------------------------------------------------------------------

type AttemptLogs = {
  appendLog(attemptId: string, type: string, content: Record<string, unknown>): Promise<unknown>;
  listLogs(attemptId: string, afterSeq?: number): Promise<unknown>;
};

/**
 * The attempts this process runs that keep their lifecycle only. While one
 * runs, its full rows are held in memory, where the result, the token counts
 * and the failure code are read from them; only filtered rows are written.
 */
export class LifecycleOnlyAttempts {
  /**
   * An attempt's full rows while it runs, then null. The mark outlives the
   * run because a killed process can still log a line after its result.
   */
  private readonly attempts = new Map<string, LogEntry[] | null>();

  has(attemptId: string): boolean {
    return this.attempts.has(attemptId);
  }

  /** Wraps an attempt log: marked attempts write filtered rows and read back their own full ones. */
  guard<T extends AttemptLogs>(logs: T): T {
    return {
      ...logs,
      appendLog: async (attemptId: string, type: string, content: Record<string, unknown>) => {
        if (!this.has(attemptId)) return logs.appendLog(attemptId, type, content);
        this.attempts.get(attemptId)?.push({ type, content });
        const entry = lifecycleLogEntry(type, content, content?.error ? this.failureCode(attemptId, String(content.error)) : undefined);
        return logs.appendLog(attemptId, entry.type, entry.content);
      },
      listLogs: async (attemptId: string, afterSeq?: number) => {
        const full = this.attempts.get(attemptId);
        return full ? full.map((entry, index) => ({ seq: index + 1, ...entry })) : logs.listLogs(attemptId, afterSeq);
      },
    };
  }

  /** Runs a harness attempt, filtered throughout when its invocation says `log: lifecycle`. */
  runHarness(invocation: HarnessInvocation, execute: () => Promise<HarnessResult>): Promise<HarnessResult> {
    const { attemptId } = invocation;
    if (!keepsLifecycleOnly(invocation)) return execute();
    return this.run(attemptId, execute, (result) =>
      lifecycleResult(result, result.error ? this.failureCode(attemptId, result.error) : undefined));
  }

  /** Runs a marked attempt: its rows are filtered, and `reduce` filters what it returns. */
  async run<R>(attemptId: string, execute: () => Promise<R>, reduce: (result: R) => R): Promise<R> {
    this.attempts.set(attemptId, []);
    try {
      return reduce(await execute());
    } catch (error) {
      throw new Error(this.failureText(attemptId, error instanceof Error ? error.message : String(error)));
    } finally {
      this.attempts.set(attemptId, null);
    }
  }

  /** Error text for the process's own output: as it is, or for a marked attempt its code and fixed words. */
  failureText(attemptId: string, message: string): string {
    return this.has(attemptId) ? failureText(this.failureCode(attemptId, message)) : message;
  }

  /** The failure code for an attempt's error: the platform's own message, else what the harness reported. */
  failureCode(attemptId: string, message: string): LifecycleFailureCode {
    const platform = platformFailureCode(message);
    if (platform) return platform;
    const entries = this.attempts.get(attemptId) ?? [];
    return harnessFailureCode(harnessErrorText(entries))
      ?? (entries.some((entry) => entry.type === 'lifecycle_harness_start') ? 'harness_failed' : 'job_failed');
  }
}
