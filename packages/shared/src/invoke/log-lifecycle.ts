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
 * detail and never leaks it. Job code can send any row it likes, so no field
 * keeps text of the sender's choosing: a name comes from a fixed list, a
 * number and a time have a bounded length, and an id is left out (the job and
 * its attempt already carry them).
 */

import type { HarnessInvocation, HarnessResult } from '../types/harness.js';
import type { RunnerResultReport } from './runner-protocol.js';
import type { ExtractedResult, LogEntry } from './types.js';
import type { ResolvedGitMetadata } from '../schemas/git-controls.js';
import { isAuthErrorMessage } from '../harnesses/auth-errors.js';
import { VALID_TOOLCHAINS } from '../schemas/agent-config.js';
import { JOB_CANCELLED } from './job-cancellation.js';
import {
  LIFECYCLE_HARNESSES,
  LIFECYCLE_HOOKS,
  LIFECYCLE_KINDS,
  LIFECYCLE_SECRET_KEYS,
  LIFECYCLE_START_STAGES,
  LIFECYCLE_TOOLCHAIN_EVENTS,
  lifecycleModelName,
  lifecycleProviderName,
  lifecycleToolName,
} from './lifecycle-names.js';
import { extractResults } from './result-extraction.js';
import { RUNNER_CLASSES } from './runner-sandbox.js';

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

/** What a value may depend on besides itself: the model the job names. */
interface KeepContext { model?: string }

/** Returns the value as it is kept, or undefined to drop it. */
type Keep = (value: unknown, context: KeepContext) => unknown;

const oneOf = (...values: readonly string[]): Keep => (value) => (values.includes(value as string) ? value : undefined);
const named = (name: (value: string, context: KeepContext) => string): Keep =>
  (value, context) => (typeof value === 'string' ? name(value, context) : undefined);
const flag: Keep = (value) => (typeof value === 'boolean' ? value : undefined);

/** A whole number from 0 to `max`; a fraction (of a millisecond) is rounded. */
const upTo = (max: number) => (value: unknown): number | undefined => {
  const whole = typeof value === 'number' ? Math.round(value) : NaN;
  return whole >= 0 && whole <= max ? whole : undefined;
};
/** A count of tokens or milliseconds. */
const count = upTo(9_999_999_999);
const exitCode = upTo(255);
/** A sum of money or a weight: at most twelve digits and eight decimals. */
const amount: Keep = (value) =>
  ((typeof value === 'number' || typeof value === 'string') && /^\d{1,12}(\.\d{1,8})?$/.test(String(value)) ? value : undefined);
const currency: Keep = (value) => (typeof value === 'string' && /^([A-Za-z]{3}|sats|credits)$/.test(value) ? value : undefined);
/** A time as `Date.toISOString` writes it. */
const time: Keep = (value) =>
  (typeof value === 'string' && /^20\d\d-\d\d-\d\dT[\d:.]{12}Z$/.test(value) && Number.isFinite(Date.parse(value)) ? value : undefined);
const failure: Keep = (value) => (typeof value === 'string' ? platformFailureCode(value) ?? undefined : undefined);

const tool = named(lifecycleToolName);
const provider = named(lifecycleProviderName);
const model = named((value, context) => lifecycleModelName(value, context.model));
const toolchain = oneOf(...VALID_TOOLCHAINS);

type Fields = (value: unknown, context?: KeepContext) => Record<string, unknown> | undefined;

function fields(rules: Record<string, Keep>): Fields {
  return (value, context = {}) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const kept: Record<string, unknown> = {};
    for (const [key, keep] of Object.entries(rules)) {
      if (!Object.hasOwn(value, key)) continue;
      const original = (value as Record<string, unknown>)[key];
      const result = original === null ? null : keep(original, context);
      if (result !== undefined) kept[key] = result;
    }
    return kept;
  };
}

const USAGE = fields({
  input_tokens: count, output_tokens: count, cache_read_tokens: count, cache_write_tokens: count, reasoning_tokens: count,
});

const AUTH_EVENTS = ['claude_auth_selected', 'codex_auth_selected', 'claude_auth_failed'];

/** Which credential the harness used: where it is kept and the level it belongs to, never whose it is. */
const AUTH = {
  event: oneOf(...AUTH_EVENTS), harness: oneOf(...LIFECYCLE_HARNESSES), selected: flag,
  source: oneOf('eve-secret', 'none', 'api_key', 'auth_json', 'oauth_access_token', 'preexisting'),
  secret_key: oneOf(...LIFECYCLE_SECRET_KEYS), scope_type: oneOf('project', 'org', 'user', 'system', 'unknown'),
  token_class: oneOf('setup-token', 'oauth', 'api-key'), credentials_materialized: flag, base_url_set: flag,
};

const REASONING = oneOf('low', 'medium', 'high', 'x-high');

const LIFECYCLE_META = fields({
  ...AUTH,
  kind: oneOf(...LIFECYCLE_KINDS),
  permission: oneOf('default', 'auto_edit', 'never', 'yolo'), model, reasoning: REASONING,
  harness_options: fields({ model, reasoning_effort: REASONING }),
  exit_code: exitCode, count: upTo(9999), elapsed_ms: count, had_repo_path: flag, hook_name: oneOf(...LIFECYCLE_HOOKS),
  runtime: oneOf('k8s', 'agent-runtime'), backend: oneOf('pod', 'sandbox', 'spare'), runner_class: oneOf(...RUNNER_CLASSES), warm: flag,
  stage: oneOf('unscheduled', 'starting', 'ready', 'ended'), ready_ms: count, total_ms: count,
  ms: fields(Object.fromEntries(LIFECYCLE_START_STAGES.map((stage) => [stage, count]))),
});

const LIFECYCLE = {
  ts: time, phase: oneOf('workspace', 'hook', 'secrets', 'services', 'harness', 'runner'), action: oneOf('start', 'end', 'log'),
  duration_ms: count, success: flag, error: failure, meta: LIFECYCLE_META,
};

const BUDGET = {
  trigger: oneOf('llm.call', 'timer', 'final', 'spawn_error'), reason: oneOf('max_tokens exceeded', 'max_cost exceeded'),
  max_tokens: count, max_cost: fields({ currency, amount }), currency,
  estimated_total: amount, estimated_byok_total: amount, estimated_billed_total: amount,
  total_tokens: count, weighted_tokens: count, cache_read_tokens: count,
  cache_read_token_weight: amount, cache_read_tokens_excluded: count,
};

/** The rows of a script step, and toolchain set-up. */
const STATUS = {
  kind: oneOf(...LIFECYCLE_KINDS), event_type: oneOf(...LIFECYCLE_TOOLCHAIN_EVENTS), toolchain_event: oneOf(...LIFECYCLE_TOOLCHAIN_EVENTS),
  toolchain, error_code: failure, code: failure, timestamp: time, timeout_seconds: count, exit_code: exitCode, duration_ms: count,
};

/** Every row type that is kept, with the fields that are. */
const ROWS: Record<string, Record<string, Keep>> = {
  // A harness event: that it happened, when, and the tool's name.
  event: {
    ts: time, kind: oneOf('assistant', 'tool_use', 'tool_result', 'hitl', 'system', 'error'),
    tool, hitl: oneOf('permission', 'question', 'plan_approval'), error: failure,
  },
  'llm.call': {
    type: oneOf('llm.call'), ts: time, provider, model, source: oneOf('byok', 'managed'), status: oneOf('ok', 'error'),
    latency_ms: count, usage: USAGE,
  },
  system: { event: oneOf('completed'), exitCode, durationMs: count },
  'budget.summary': BUDGET,
  'budget.exceeded': BUDGET,
  ...Object.fromEntries(AUTH_EVENTS.map((type) => [type, AUTH])),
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
 * as an empty `event`, so that the job still shows signs of life. `model` is
 * the one the job names, kept under that name. `failure` is the code for the
 * row's error when the caller knows it; a set-up phase has its own.
 */
export function lifecycleLogEntry(
  type: string,
  content: unknown,
  known: { model?: string; failure?: LifecycleFailureCode } = {},
): LogEntry {
  const phase = LIFECYCLE_ROW.exec(type)?.[1];
  const rules = phase ? LIFECYCLE : Object.hasOwn(ROWS, type) ? ROWS[type] : undefined;
  if (!rules) return { type: 'event', content: {} };
  const kept = fields(rules)(content, known) ?? {};
  if ('error' in rules && (content as { error?: unknown } | null)?.error) {
    if (type === 'event' && known.failure) kept.error = known.failure;
    kept.error ??= PHASE_FAILURES[phase ?? ''] ?? known.failure ?? 'harness_failed';
  }
  // The renderers know a harness event by its `raw`; nothing of it is kept.
  if (type === 'event' && kept.kind) kept.raw = {};
  return { type, content: kept };
}

// ---------------------------------------------------------------------------
// What a result keeps
// ---------------------------------------------------------------------------

/** The fields that have a value. */
const present = <T extends object>(values: T): Partial<T> =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Partial<T>;

const STATUSES = ['waiting', 'success', 'failed', 'prepared'];
const WAKE_ON = ['child.done', 'children.all_done', 'thread.message'];

/**
 * The part of a `json-result` the platform acts on: `eve.status`, the
 * conditions a waiting job wakes on, and a script's exit and error codes.
 */
export function lifecycleResultJson(resultJson: unknown): Record<string, unknown> | undefined {
  const { eve, exit_code: scriptExit, error_code: errorCode } = (resultJson ?? {}) as Record<string, unknown>;
  const { status, wait } = (eve ?? {}) as { status?: unknown; wait?: { wake_on?: unknown } | null };
  const known = typeof status === 'string' && STATUSES.includes(status.toLowerCase()) ? status.toLowerCase() : undefined;
  const asked = Array.isArray(wait?.wake_on) ? wait.wake_on : [];
  const wakeOn = WAKE_ON.filter((condition) => asked.includes(condition));
  const kept = {
    ...(known ? { eve: { status: known, ...(wakeOn.length > 0 ? { wait: { wake_on: wakeOn } } : {}) } } : {}),
    ...present({ exit_code: exitCode(scriptExit) }),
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
    ...present({ durationMs: count(result.durationMs), tokenInput: count(result.tokenInput), tokenOutput: count(result.tokenOutput) }),
  };
}

const GIT = fields({
  ref_source: oneOf('env_release', 'manifest', 'project_default', 'explicit'), pushed: flag, commit_count: upTo(9999),
});

/** What the git controls did: how many commits, and no ref, branch or SHA, since job code can name those. */
function lifecycleGitMeta(git: ResolvedGitMetadata): ResolvedGitMetadata {
  return GIT({ ...git, ...(Array.isArray(git.commits) ? { commit_count: git.commits.length } : {}) }) ?? {};
}

/** The same for what a runner pod reports. */
export function lifecycleRunnerReport(report: RunnerResultReport): RunnerResultReport {
  const resultJson = lifecycleResultJson(report.result_json);
  return {
    success: report.success,
    exit_code: exitCode(report.exit_code) ?? 1,
    ...(report.error ? { error: lifecycleFailure(String(report.error)) } : {}),
    ...(isLifecycleFailureCode(report.error_code) ? { error_code: report.error_code } : {}),
    ...(resultJson ? { result_json: resultJson } : {}),
    ...present({ duration_ms: count(report.duration_ms), token_input: count(report.token_input), token_output: count(report.token_output) }),
    ...(report.git && typeof report.git === 'object' ? { git: lifecycleGitMeta(report.git) } : {}),
  };
}

// ---------------------------------------------------------------------------
// What a runner reports beside its log and result
// ---------------------------------------------------------------------------

const RESOURCE_COUNTS = {
  resource_count: upTo(9999), resolved_count: upTo(9999), missing_optional_count: upTo(9999), failed_required_count: upTo(9999),
};
const toolchains: Keep = (value) =>
  (Array.isArray(value) ? VALID_TOOLCHAINS.filter((known) => value.includes(known)) : undefined);

const RUNTIME_META = fields({
  orgfs_mount: fields({ mode: oneOf('none', 'read', 'write'), mounted: flag }),
  resource_hydration: fields(RESOURCE_COUNTS),
  resource_index_path: oneOf('.eve/resources/index.json'),
  toolchains: fields({
    execution_mode: oneOf('inline', 'runner'), requested: toolchains, resolved: toolchains, missing: toolchains,
    source: oneOf('cache_hit', 'installed', 'mixed', 'init_container', 'unavailable'), toolchain, error_code: failure,
  }),
  self_check: fields({ mode: oneOf('enforce', 'audit', 'off'), metadata_reachable: flag, kubernetes_reachable: flag, checked_at: time }),
});

/** What a runner reports for its attempt's `runtime_meta`: flags, counts and fixed names. */
export function lifecycleRuntimeMeta(meta: unknown): Record<string, unknown> {
  return RUNTIME_META(meta) ?? {};
}

/** The payload of a runner's resource hydration event: how many resources, not which. */
export function lifecycleEventPayload(payload: unknown): Record<string, unknown> {
  return fields(RESOURCE_COUNTS)(payload) ?? {};
}

// ---------------------------------------------------------------------------
// In a process that runs jobs
// ---------------------------------------------------------------------------

type AttemptLogs = {
  appendLog(attemptId: string, type: string, content: Record<string, unknown>): Promise<unknown>;
  listLogs(attemptId: string, afterSeq?: number): Promise<unknown>;
};

interface LifecycleOnlyAttempt {
  /** Its full rows while it runs, then none. */
  rows: LogEntry[] | null;
  /** The model the job names. */
  model?: string;
}

/**
 * How long an attempt stays marked once it has ended. A killed process can
 * still log a line after its result; an hour later none is left to.
 */
const MARK_AFTER_END_MS = 60 * 60 * 1000;

/**
 * The attempts this process runs that keep their lifecycle only. While one
 * runs, its full rows are held in memory, where the result, the token counts
 * and the failure code are read from them; only filtered rows are written.
 */
export class LifecycleOnlyAttempts {
  private readonly attempts = new Map<string, LifecycleOnlyAttempt>();

  has(attemptId: string): boolean {
    return this.attempts.has(attemptId);
  }

  /** Wraps an attempt log: marked attempts write filtered rows and read back their own full ones. */
  guard<T extends AttemptLogs>(logs: T): T {
    return {
      ...logs,
      appendLog: async (attemptId: string, type: string, content: Record<string, unknown>) => {
        if (!this.has(attemptId)) return logs.appendLog(attemptId, type, content);
        const attempt = this.attempts.get(attemptId);
        attempt?.rows?.push({ type, content });
        const entry = lifecycleLogEntry(type, content, {
          model: attempt?.model,
          // A harness event's error is the harness's text; the other rows' errors are the platform's.
          ...(content?.error ? { failure: this.failureCode(attemptId, type === 'event' ? '' : String(content.error)) } : {}),
        });
        return logs.appendLog(attemptId, entry.type, entry.content);
      },
      listLogs: async (attemptId: string, afterSeq?: number) => {
        const full = this.attempts.get(attemptId)?.rows;
        return full ? full.map((entry, index) => ({ seq: index + 1, ...entry })) : logs.listLogs(attemptId, afterSeq);
      },
    };
  }

  /** Runs a harness attempt, filtered throughout when its invocation says `log: lifecycle`. */
  runHarness(invocation: HarnessInvocation, execute: () => Promise<HarnessResult>): Promise<HarnessResult> {
    const { attemptId } = invocation;
    if (!keepsLifecycleOnly(invocation)) return execute();
    return this.run(attemptId, execute, (result) =>
      lifecycleResult(result, result.error ? this.failureCode(attemptId, result.error) : undefined), invocation.harness_options?.model);
  }

  /** Runs a marked attempt: its rows are filtered, and `reduce` filters what it returns. */
  async run<R>(attemptId: string, execute: () => Promise<R>, reduce: (result: R) => R, model?: string): Promise<R> {
    const attempt: LifecycleOnlyAttempt = { rows: [], model };
    this.attempts.set(attemptId, attempt);
    try {
      return reduce(await execute());
    } catch (error) {
      throw new Error(this.failureText(attemptId, error instanceof Error ? error.message : String(error)));
    } finally {
      attempt.rows = null;
      setTimeout(() => {
        if (this.attempts.get(attemptId) === attempt) this.attempts.delete(attemptId);
      }, MARK_AFTER_END_MS).unref();
    }
  }

  /**
   * What a harness's rows add up to. For a marked attempt without its error
   * text, which can be the model's own words: its failure is named from the
   * channels that carry only errors (`failureCode`).
   */
  extractResults(attemptId: string, rows: LogEntry[]): ExtractedResult {
    const extracted = extractResults(rows);
    if (this.has(attemptId)) delete extracted.errorMessage;
    return extracted;
  }

  /** Error text for the process's own output: as it is, or for a marked attempt its code and fixed words. */
  failureText(attemptId: string, message: string): string {
    return this.has(attemptId) ? failureText(this.failureCode(attemptId, message)) : message;
  }

  /** What an attempt records of its git work: as it is, or for a marked attempt its counts and flags. */
  gitMeta<T extends ResolvedGitMetadata | undefined>(attemptId: string, git: T): T {
    return (git && this.has(attemptId) ? lifecycleGitMeta(git) : git) as T;
  }

  /** An `error` field for `runtime_meta`, whose `error_code` says it: left out for a marked attempt. */
  errorField(attemptId: string, error: string | undefined): { error?: string } {
    return this.has(attemptId) ? {} : { error };
  }

  /** The failure code for an error the platform raised (`message`), else for what the harness reported. */
  failureCode(attemptId: string, message: string): LifecycleFailureCode {
    const platform = platformFailureCode(message);
    if (platform) return platform;
    const entries = this.attempts.get(attemptId)?.rows ?? [];
    return harnessFailureCode(harnessErrorText(entries))
      ?? (entries.some((entry) => entry.type === 'lifecycle_harness_start') ? 'harness_failed' : 'job_failed');
  }
}
