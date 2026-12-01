import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveEveAgentCliCommand } from './eve-agent-cli-command';

describe('resolveEveAgentCliCommand', () => {
  const dirs: string[] = [];
  const dist = (...files: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'eve-agent-cli-dist-'));
    for (const file of files) writeFileSync(join(dir, file), '');
    dirs.push(dir);
    return dir;
  };
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  it('prefers the bundle', async () => {
    const dir = dist('index.bundle.js', 'index.js');
    expect(await resolveEveAgentCliCommand({}, dir, '/node')).toEqual({ binary: '/node', prefixArgs: [join(dir, 'index.bundle.js')] });
  });

  it('runs the module graph with EVE_AGENT_CLI_UNBUNDLED=1', async () => {
    const dir = dist('index.bundle.js', 'index.js');
    expect(await resolveEveAgentCliCommand({ EVE_AGENT_CLI_UNBUNDLED: '1' }, dir, '/node')).toEqual({ binary: '/node', prefixArgs: [join(dir, 'index.js')] });
  });

  it('falls back to the module graph when the build made no bundle', async () => {
    const dir = dist('index.js');
    expect(await resolveEveAgentCliCommand({}, dir, '/node')).toEqual({ binary: '/node', prefixArgs: [join(dir, 'index.js')] });
  });

  it('falls back to eve-agent-cli on PATH without a build', async () => {
    expect(await resolveEveAgentCliCommand({}, dist(), '/node')).toEqual({ binary: 'eve-agent-cli', prefixArgs: [] });
  });

  it('uses EVE_AGENT_CLI_PATH first', async () => {
    const dir = dist('index.bundle.js');
    expect(await resolveEveAgentCliCommand({ EVE_AGENT_CLI_PATH: '/opt/cli' }, dir, '/node')).toEqual({ binary: '/opt/cli', prefixArgs: [] });
  });
});
