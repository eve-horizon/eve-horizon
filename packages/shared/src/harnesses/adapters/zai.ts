import { resolveClaudeConfigDir } from '../config.js';
import type { HarnessAdapter } from './types.js';
import { mapReasoningForMode } from './reasoning.js';

/**
 * Z.ai's Anthropic-compatible endpoint (docs.z.ai/devpack/tool/claude). The
 * project's ANTHROPIC_BASE_URL is the Anthropic provider's and Z_AI_BASE_URL
 * is Z.ai's OpenAI-style endpoint: neither is read.
 */
export const ZAI_ANTHROPIC_BASE_URL = 'https://api.z.ai/api/anthropic';

/**
 * The GLM models Claude Code's model tiers map to, as Z.ai's Claude Code
 * guide sets them. `[1m]` tells Claude Code the context window (1M tokens);
 * it is stripped before the request.
 */
export const ZAI_CLAUDE_CODE_MODELS = {
  fable: 'glm-5.4[1m]',
  opus: 'glm-5.4[1m]',
  sonnet: 'glm-5.4[1m]',
  haiku: 'glm-5.3-flash[1m]',
} as const;

/**
 * Z.ai through the one Claude Code install: `claude` with Z.ai's endpoint,
 * the Z.ai key as its bearer token and GLM models for each tier, in a per-job
 * config dir outside the checkout. No Anthropic credential is passed (the
 * worker removes any from the final env), and no second Claude Code copy is
 * needed.
 */
export const zaiAdapter: HarnessAdapter = {
  name: 'zai',
  description: 'Z.ai GLM models through Claude Code.',
  reasoningMode: 'thinking_tokens',
  egressHosts: ['api.z.ai'],
  capabilities: {
    supports_model: true,
    model_notes: 'Model override supported via ZAI_MODEL or --model (a GLM model ID; fable, opus, sonnet and haiku map to GLM models). Default: sonnet.',
    model_examples: ['glm-5.4', 'glm-5.3-flash', 'sonnet'],
    reasoning: {
      supported: true,
      levels: ['low', 'medium', 'high', 'x-high'],
      mode: 'thinking_tokens',
      notes: 'Reasoning effort maps to thinking-token budget in adapter.',
    },
  },
  buildOptions: async (ctx) => {
    const apiKey = ctx.env.Z_AI_API_KEY ?? ctx.env.ZAI_API_KEY;
    if (!apiKey) {
      throw new Error('Zai harness requires Z_AI_API_KEY environment variable');
    }
    // Never a Claude model: CLAUDE_MODEL is not read, and an explicit model
    // (a tier alias by default) wins over ANTHROPIC_MODEL or a settings file.
    const model = ctx.invocation.harness_options?.model ?? (ctx.env.ZAI_MODEL || 'sonnet');
    const variant = ctx.invocation.harness_options?.variant ?? ctx.invocation.variant;
    const reasoning = mapReasoningForMode(
      'thinking_tokens',
      ctx.invocation.harness_options?.reasoning_effort,
    );
    const configDir = await ctx.helpers.prepareClaudeConfigDir({
      configDir: resolveClaudeConfigDir('zai', variant, { repoPath: ctx.repoPath, env: ctx.env }),
      harness: 'zai',
      variant,
    });
    return {
      harness: ctx.harness,
      permission: ctx.permission,
      variant,
      model,
      reasoning,
      env: {
        ANTHROPIC_BASE_URL: ZAI_ANTHROPIC_BASE_URL,
        ANTHROPIC_AUTH_TOKEN: apiKey,
        ANTHROPIC_DEFAULT_FABLE_MODEL: ZAI_CLAUDE_CODE_MODELS.fable,
        ANTHROPIC_DEFAULT_OPUS_MODEL: ZAI_CLAUDE_CODE_MODELS.opus,
        ANTHROPIC_DEFAULT_SONNET_MODEL: ZAI_CLAUDE_CODE_MODELS.sonnet,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: ZAI_CLAUDE_CODE_MODELS.haiku,
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000',
        API_TIMEOUT_MS: '3000000',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CONFIG_DIR: configDir,
      },
    };
  },
};
