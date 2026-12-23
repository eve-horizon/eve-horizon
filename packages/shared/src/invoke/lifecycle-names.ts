/**
 * The names a job that keeps its lifecycle only (`hints.log: lifecycle`) may
 * have in its record. Job code can send any row, and a model can call a tool
 * by any name, so a name is kept only when the platform knows it already.
 */

import { HARNESS_NAMES } from '../harnesses/registry.js';
import { DEFAULT_RATE_CARD_V1 } from '../pricing/default-rate-card.js';
import { normalizeModelName } from '../pricing/model-normalization.js';
import { PROVIDER_REGISTRY } from '../providers/registry.js';
import type { RunnerStartupTiming } from './runner-startup.js';

/** What a name nobody knows is stored as. */
export const OTHER = 'other';

/** The tools the supported harnesses bring with them. */
const HARNESS_TOOLS = new Set([
  // Claude Code
  'Agent', 'AskUserQuestion', 'Bash', 'BashOutput', 'Edit', 'EnterPlanMode', 'EnterWorktree', 'ExitPlanMode', 'ExitWorktree',
  'Glob', 'Grep', 'KillBash', 'KillShell', 'ListMcpResourcesTool', 'LS', 'LSP', 'Monitor', 'MultiEdit', 'NotebookEdit',
  'NotebookRead', 'Read', 'ReadMcpResourceTool', 'SendMessage', 'Skill', 'SlashCommand', 'StructuredOutput', 'Task',
  'TaskCreate', 'TaskGet', 'TaskList', 'TaskOutput', 'TaskStop', 'TaskUpdate', 'TodoRead', 'TodoWrite', 'ToolSearch',
  'WebFetch', 'WebSearch', 'Write',
  // Codex
  'apply_patch', 'exec_command', 'local_shell', 'shell', 'unified_exec', 'update_plan', 'view_image', 'web_search', 'write_stdin',
  // Gemini
  'glob', 'google_web_search', 'grep_search', 'list_directory', 'read_file', 'read_many_files', 'replace', 'run_shell_command',
  'save_memory', 'search_file_content', 'web_fetch', 'write_file', 'write_todos',
  // pi
  'bash', 'edit', 'find', 'grep', 'ls', 'read', 'write',
]);

/** A tool as it is kept: a harness's own by its name, any MCP tool as `mcp`, the rest as `other`. */
export function lifecycleToolName(tool: string): string {
  if (HARNESS_TOOLS.has(tool)) return tool;
  return tool === 'mcp' || tool.startsWith('mcp__') ? 'mcp' : OTHER;
}

const RATES = [DEFAULT_RATE_CARD_V1.llm.byok, DEFAULT_RATE_CARD_V1.llm.managed];
const PROVIDERS = new Set(['unknown', ...PROVIDER_REGISTRY.map((provider) => provider.name), ...RATES.flatMap(Object.keys)]);
const MODELS = new Set(RATES.flatMap((byProvider) => Object.values(byProvider).flatMap(Object.keys)));

export function lifecycleProviderName(provider: string): string {
  return PROVIDERS.has(provider) ? provider : OTHER;
}

/**
 * A model as it is kept: the model the job names (`configured`, from the job
 * itself), or one on Eve's own rate card, under the card's name for it.
 */
export function lifecycleModelName(model: string, configured?: string): string {
  const bare = normalizeModelName('', model);
  if (configured && (model === configured || bare === normalizeModelName('', configured))) return configured;
  return MODELS.has(bare) ? bare : OTHER;
}

export const LIFECYCLE_HARNESSES: readonly string[] = HARNESS_NAMES;

/** The secrets a harness credential comes from. */
export const LIFECYCLE_SECRET_KEYS = [
  'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_AUTH_JSON_B64', 'CODEX_OAUTH_ACCESS_TOKEN',
];

/** What a lifecycle row, a script's status row and a toolchain row say they are about. */
export const LIFECYCLE_KINDS = [
  'app_cli_discovery', 'browser_probe', 'claude_auth_failed', 'claude_auth_selected', 'codex_auth_selected', 'credentials_write',
  'git_clone', 'heartbeat', 'runner_pod_created', 'runner_pod_ready', 'runner_pod_waiting', 'runner_secrets_bound',
  'runner_submitted', 'secrets_allowlist', 'skills_materialize_skipped', 'skills_materialized', 'toolchain',
];

export const LIFECYCLE_TOOLCHAIN_EVENTS = ['cache_hit', 'install_wait', 'install_start', 'install_done', 'env_loaded', 'provision_failed'];

export const LIFECYCLE_HOOKS = ['on-clone', 'post-clone', 'on-reuse', 'on-acquire', 'on-release'];

/** The parts of a runner pod's start (`RunnerStartupTiming.ms`). */
export const LIFECYCLE_START_STAGES = [
  'worker', 'egress', 'fallback', 'create', 'ready', 'schedule', 'volume', 'init', 'pull', 'start', 'boot', 'health', 'submit', 'total',
] as const satisfies ReadonlyArray<keyof RunnerStartupTiming['ms']>;
