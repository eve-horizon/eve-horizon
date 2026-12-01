import { describe, expect, it } from 'vitest';

import { claudeAdapter, mclaudeAdapter, zaiAdapter } from '../../../../packages/eve-agent-cli/src/harnesses/claude';
import { buildCodeCommand } from '../../../../packages/eve-agent-cli/src/harnesses/code';

const envBase = { PATH: '/usr/bin' } as Record<string, string | undefined>;

describe('harness CLI command construction', () => {
  it('passes Codex reasoning with the installed Codex CLI config override', () => {
    const { command } = buildCodeCommand({
      harness: 'codex',
      prompt: 'hello',
      permission: 'auto_edit',
      workspace: '/workspace',
      env: { ...envBase, OPENAI_API_KEY: 'sk-test' },
      model: 'gpt-5.5',
      reasoning: 'low',
    });

    expect(command.binary).toBe('codex');
    expect(command.args).toContain('-c');
    expect(command.args).toContain('model_reasoning_effort="low"');
    expect(command.args).not.toContain('--reasoning');
    expect(command.args).not.toContain('--reasoning-effort');
  });

  it('normalizes Claude Opus 4.7 model aliases and passes thinking tokens', () => {
    const { command } = claudeAdapter.buildCommand({
      harness: 'claude',
      prompt: 'hello',
      permission: 'yolo',
      workspace: '/workspace',
      env: { ...envBase },
      model: 'opus4.7',
      reasoning: '32000',
    });

    expect(command.binary).toBe('claude');
    expect(command.args).toContain('--model');
    expect(command.args).toContain('claude-opus-4-7');
    expect(command.args).not.toContain('opus4.7');
    expect(command.env.MAX_THINKING_TOKENS).toBe('32000');
  });

  it('runs mclaude and zai on the one claude install; normalizes Opus aliases for mclaude but not Z.ai', () => {
    const mclaude = mclaudeAdapter.buildCommand({
      harness: 'mclaude',
      prompt: 'hello',
      permission: 'yolo',
      workspace: '/workspace',
      env: { ...envBase },
      model: 'claude-opus-4-7',
      reasoning: '16000',
    });
    const zai = zaiAdapter.buildCommand({
      harness: 'zai',
      prompt: 'hello',
      permission: 'yolo',
      workspace: '/workspace',
      env: { ...envBase },
      model: 'claude-opus-4-7',
    });

    expect(mclaude.command.args).toContain('claude-opus-4-7');
    expect(mclaude.command.args).not.toContain('opus');
    expect(mclaude.command.env.MAX_THINKING_TOKENS).toBe('16000');
    expect(zai.command.args).toContain('claude-opus-4-7');
    expect(mclaude.command.binary).toBe('claude');
    expect(zai.command.binary).toBe('claude');
    // Z.ai serves neither Anthropic's web search nor WebFetch's preflight.
    expect(zai.command.args.join(' ')).toContain('--disallowedTools WebSearch,WebFetch');
    expect(mclaude.command.args).not.toContain('--disallowedTools');
    // mclaude and zai skip permission prompts by default; claude asks.
    for (const adapter of [mclaudeAdapter, zaiAdapter]) {
      const { command } = adapter.buildCommand({ harness: adapter.name, prompt: 'x', permission: 'default', workspace: '/workspace', env: { ...envBase } });
      expect(command.args).toContain('--dangerously-skip-permissions');
    }
  });
});
