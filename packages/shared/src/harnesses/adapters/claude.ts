import { resolveClaudeConfigDir } from '../config.js';
import type { HarnessAdapter } from './types.js';
import { mapReasoningForMode } from './reasoning.js';
import { normalizeClaudeCodeModelAlias } from '../model-aliases.js';

/**
 * Factory for the two Claude Code adapters, identical except for the harness
 * name passed to config-dir resolution and auth. Both run the one `claude`
 * install; mclaude differs only in eve-agent-cli, where its default
 * permission skips prompts.
 */
function createClaudeFamilyAdapter(
  name: 'claude' | 'mclaude',
  description: string,
): HarnessAdapter {
  return {
    name,
    description,
    reasoningMode: 'thinking_tokens',
    // Claude Code with ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN (a long-lived
    // token: no refresh). Telemetry is off in the runner image.
    egressHosts: ['api.anthropic.com'],
    capabilities: {
      supports_model: true,
      model_notes: 'Model override supported via CLAUDE_MODEL or --model. Opus 4.7 forms such as opus4.7 and opus-4-7 are normalized to claude-opus-4-7; the bare opus alias resolves to Opus 5.5.',
      model_examples: ['claude-fable-5-1', 'claude-opus-5-5', 'claude-fable-5', 'opus', 'sonnet', 'haiku'],
      reasoning: {
        supported: true,
        levels: ['low', 'medium', 'high', 'x-high'],
        mode: 'thinking_tokens',
        notes: 'Reasoning effort maps to thinking-token budget in adapter.',
      },
    },
    buildOptions: async (ctx) => {
      const model = normalizeClaudeCodeModelAlias(
        ctx.invocation.harness_options?.model ??
        (ctx.env.CLAUDE_MODEL || 'sonnet'),
      );
      const variant = ctx.invocation.harness_options?.variant ?? ctx.invocation.variant;
      const reasoning = mapReasoningForMode(
        'thinking_tokens',
        ctx.invocation.harness_options?.reasoning_effort,
      );
      const configDir = resolveClaudeConfigDir(name, variant, {
        repoPath: ctx.repoPath,
        env: ctx.env,
      });
      const auth = await ctx.helpers.resolveMclaudeAuth({ configDir, harness: name, variant });
      const effectiveConfigDir = auth.configDir ?? configDir;

      return {
        harness: ctx.harness,
        permission: ctx.permission,
        variant,
        model,
        reasoning,
        env: {
          ...auth.env,
          ANTHROPIC_BASE_URL: ctx.env.ANTHROPIC_BASE_URL,
          CLAUDE_CONFIG_DIR: effectiveConfigDir,
          // A job needs the model API only. Claude Code's telemetry, error
          // reporting and update checks cost about a second of its start
          // (more where egress drops those hosts), and send job data nowhere useful.
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        },
      };
    },
  };
}

export const mclaudeAdapter = createClaudeFamilyAdapter(
  'mclaude',
  'Claude Code (Anthropic), skipping permission prompts by default.',
);

export const claudeAdapter = createClaudeFamilyAdapter(
  'claude',
  'Claude Code CLI (direct).',
);
