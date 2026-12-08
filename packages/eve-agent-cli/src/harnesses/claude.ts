import { CHECKOUT_SETTINGS_ENV, CLAUDE_CODE_PROVIDER_SWITCHES, normalizeClaudeCodeModelAlias, resolveClaudeConfigDir, strictClaudeSettingsArgs } from '@eve/shared';
import type { CliHarnessAdapter, CliContext, HarnessCommand } from './types';

const CLAUDE_ARGS = ['--print', '--verbose', '--output-format', 'stream-json'];

type ClaudeFamilyOptions = {
  /**
   * The harness, and its config-dir namespace under .agent/harnesses/<name>.
   * All three run the one Claude Code install (`claude`); zai's env points it
   * at Z.ai (the shared zai adapter).
   */
  name: 'claude' | 'mclaude' | 'zai';
  /**
   * claude keeps '--permission-mode default'. mclaude and zai run headless,
   * where 'default' cannot prompt, so it falls back to
   * '--dangerously-skip-permissions' (yolo); the sandbox provides security,
   * not permission prompts.
   */
  defaultPermissionToYolo: boolean;
  /**
   * Tools the provider's endpoint cannot serve: Z.ai has no server-side web
   * search, and WebFetch's preflight goes to Anthropic.
   */
  disallowedTools?: string[];
  /**
   * Another provider's endpoint (zai): the env must carry its base URL and
   * bearer token (the shared adapter sets them), and any Anthropic API key,
   * OAuth token or cloud-provider switch is dropped, so the harness never
   * falls back to Anthropic or sends the key elsewhere.
   */
  foreignProvider?: boolean;
};

function buildClaudeFamilyCommand(
  ctx: CliContext,
  opts: ClaudeFamilyOptions,
): { command: HarnessCommand; warnings: string[] } {
  const env = { ...ctx.env };
  if (opts.foreignProvider) {
    if (!env.ANTHROPIC_BASE_URL || !env.ANTHROPIC_AUTH_TOKEN) {
      throw new Error(`${opts.name} needs ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN for its provider (set by the ${opts.name} adapter)`);
    }
    for (const key of Object.keys(env)) {
      if (key === 'ANTHROPIC_API_KEY' || /^CLAUDE_CODE_OAUTH_/.test(key) || CLAUDE_CODE_PROVIDER_SWITCHES.includes(key)) delete env[key];
    }
  }
  if (!ctx.configDirResolved || !env.CLAUDE_CONFIG_DIR) {
    env.CLAUDE_CONFIG_DIR = resolveClaudeConfigDir(opts.name, ctx.variant, {
      repoPath: ctx.workspace,
      env,
    });
  }

  const args = [...CLAUDE_ARGS];

  // Sandbox: explicitly restrict tool access to workspace directory only
  // This prevents directory traversal attacks when multiple jobs share a worker
  args.push('--add-dir', ctx.workspace);

  // Rule harness.checkout_settings under strict: a cleaned copy of the
  // checkout's project and local settings, and only user settings besides;
  // a checkout MCP server that names a credential is refused.
  if (env[CHECKOUT_SETTINGS_ENV] === 'strict') {
    args.push(...strictClaudeSettingsArgs(ctx.workspace, env.CLAUDE_CONFIG_DIR, opts.name));
  }

  // zai models (glm-*) must not go through the Claude Code alias normalizer;
  // an explicit model (a tier alias by default) wins over ANTHROPIC_MODEL.
  const model = opts.name === 'zai' ? (ctx.model || 'sonnet') : normalizeClaudeCodeModelAlias(ctx.model);
  if (model) {
    args.push('--model', model);
  }

  if (ctx.reasoning) {
    env.MAX_THINKING_TOKENS = ctx.reasoning;
  }

  if (ctx.permission === 'auto_edit') {
    args.push('--permission-mode', 'acceptEdits');
  } else if (ctx.permission === 'never') {
    args.push('--permission-mode', 'dontAsk');
  } else if (ctx.permission === 'default' && !opts.defaultPermissionToYolo) {
    args.push('--permission-mode', 'default');
  } else {
    // 'yolo', or 'default' where interactive prompts don't work
    args.push('--dangerously-skip-permissions');
  }

  if (opts.disallowedTools?.length) {
    args.push('--disallowedTools', opts.disallowedTools.join(','));
  }

  // In --print mode Claude Code reads the prompt from stdin.
  return {
    command: {
      binary: 'claude',
      args,
      env,
      stdin: ctx.prompt,
    },
    warnings: [],
  };
}

function createClaudeFamilyAdapter(opts: ClaudeFamilyOptions): CliHarnessAdapter {
  return {
    name: opts.name,
    buildCommand: (ctx) => buildClaudeFamilyCommand(ctx, opts),
  };
}

export const claudeAdapter = createClaudeFamilyAdapter({
  name: 'claude',
  defaultPermissionToYolo: false,
});

export const mclaudeAdapter = createClaudeFamilyAdapter({
  name: 'mclaude',
  defaultPermissionToYolo: true,
});

export const zaiAdapter = createClaudeFamilyAdapter({
  name: 'zai',
  defaultPermissionToYolo: true,
  disallowedTools: ['WebSearch', 'WebFetch'],
  foreignProvider: true,
});
