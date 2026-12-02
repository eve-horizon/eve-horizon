import { describe, expect, it } from 'vitest';
import type { HarnessInvocation } from '../../types/harness.js';
import { claudeAdapter, mclaudeAdapter } from '../adapters/claude.js';
import { ZAI_ANTHROPIC_BASE_URL, ZAI_CLAUDE_CODE_MODELS, zaiAdapter } from '../adapters/zai.js';
import type { HarnessContext } from '../adapters/types.js';

function buildContext(params: {
  harness: HarnessContext['harness'];
  env?: Record<string, string | undefined>;
}): HarnessContext {
  const invocation: HarnessInvocation = {
    attemptId: 'proj_test:1:1',
    jobId: 'proj_test:1',
    projectId: 'proj_test',
    text: 'test',
    workspacePath: '/tmp/workspace',
    harness_options: {},
  };

  return {
    invocation,
    harness: params.harness,
    permission: 'default',
    repoPath: '/tmp/repo',
    env: params.env ?? {},
    helpers: {
      resolveMclaudeAuth: async () => ({
        env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
      }),
      resolveCodeAuth: async () => ({ env: {} }),
      prepareClaudeConfigDir: async (options) => `/tmp/job-home/.claude-runtime/${options.harness}/${options.variant ?? 'default'}`,
    },
  };
}

describe('Claude-family adapter base URL passthrough', () => {
  it('mclaude passes through ANTHROPIC_BASE_URL', async () => {
    const options = await mclaudeAdapter.buildOptions(
      buildContext({
        harness: 'mclaude',
        env: { ANTHROPIC_BASE_URL: 'http://bridge.local/v1' },
      }),
    );
    expect(options.env?.ANTHROPIC_BASE_URL).toBe('http://bridge.local/v1');
  });

  it('claude passes through ANTHROPIC_BASE_URL', async () => {
    const options = await claudeAdapter.buildOptions(
      buildContext({
        harness: 'claude',
        env: { ANTHROPIC_BASE_URL: 'http://bridge.local/v1' },
      }),
    );
    expect(options.env?.ANTHROPIC_BASE_URL).toBe('http://bridge.local/v1');
  });

  it.each([['claude', claudeAdapter], ['mclaude', mclaudeAdapter]] as const)('%s runs Claude Code without its non-essential traffic', async (harness, adapter) => {
    const options = await adapter.buildOptions(buildContext({ harness }));
    expect(options.env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
  });

  it('zai talks to Z.ai, whatever ANTHROPIC_BASE_URL or Z_AI_BASE_URL say', async () => {
    const options = await zaiAdapter.buildOptions(
      buildContext({
        harness: 'zai',
        env: {
          Z_AI_API_KEY: 'zai-key',
          ANTHROPIC_BASE_URL: 'http://anthropic-bridge.local/v1',
          Z_AI_BASE_URL: 'http://zai.local/v4',
        },
      }),
    );
    expect(options.env?.ANTHROPIC_BASE_URL).toBe(ZAI_ANTHROPIC_BASE_URL);
  });

  it('zai runs Claude Code with the Z.ai key as its token, GLM models and a per-job config dir', async () => {
    const options = await zaiAdapter.buildOptions(
      buildContext({
        harness: 'zai',
        env: { ZAI_API_KEY: 'zai-key', CLAUDE_MODEL: 'claude-opus-5-5' },
      }),
    );
    expect(options.env).toMatchObject({
      ANTHROPIC_AUTH_TOKEN: 'zai-key',
      ANTHROPIC_DEFAULT_FABLE_MODEL: ZAI_CLAUDE_CODE_MODELS.fable,
      ANTHROPIC_DEFAULT_OPUS_MODEL: ZAI_CLAUDE_CODE_MODELS.opus,
      ANTHROPIC_DEFAULT_SONNET_MODEL: ZAI_CLAUDE_CODE_MODELS.sonnet,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: ZAI_CLAUDE_CODE_MODELS.haiku,
      CLAUDE_CONFIG_DIR: '/tmp/job-home/.claude-runtime/zai/default',
    });
    // No Anthropic key from the adapter, and never a Claude model: the sonnet
    // tier (a GLM model) unless a model is named.
    expect(options.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(options.model).toBe('sonnet');
  });

  it('zai requires a Z.ai key', async () => {
    await expect(zaiAdapter.buildOptions(buildContext({ harness: 'zai', env: { ANTHROPIC_API_KEY: 'sk-ant' } })))
      .rejects.toThrow(/Z_AI_API_KEY/);
  });
});
