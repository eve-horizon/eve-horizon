import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveEveAgentCliCommand } from './eve-agent-cli-command';

describe('resolveEveAgentCliCommand', () => {
  const dirs: string[] = [];
  // A package dir with dist/<files>, and bin/eve-agent-cli.js unless noBin.
  const dist = (...files: string[]) => {
    const root = mkdtempSync(join(tmpdir(), 'eve-agent-cli-'));
    dirs.push(root);
    const dir = join(root, 'dist');
    mkdirSync(dir);
    mkdirSync(join(root, 'bin'));
    if (!files.includes('noBin')) writeFileSync(join(root, 'bin', 'eve-agent-cli.js'), '');
    for (const file of files.filter((f) => f !== 'noBin')) writeFileSync(join(dir, file), '');
    return dir;
  };
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  it('starts the bundle through the bin script, which enables its compile cache', async () => {
    const dir = dist('index.bundle.js', 'index.js');
    expect(await resolveEveAgentCliCommand({}, dir, '/node')).toEqual({ binary: '/node', prefixArgs: [join(dir, '..', 'bin', 'eve-agent-cli.js')] });
  });

  it('starts the bundle itself when there is no bin script', async () => {
    const dir = dist('index.bundle.js', 'index.js', 'noBin');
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
    expect(await resolveEveAgentCliCommand({}, dist('noBin'), '/node')).toEqual({ binary: 'eve-agent-cli', prefixArgs: [] });
  });

  it('uses EVE_AGENT_CLI_PATH first', async () => {
    const dir = dist('index.bundle.js');
    expect(await resolveEveAgentCliCommand({ EVE_AGENT_CLI_PATH: '/opt/cli' }, dir, '/node')).toEqual({ binary: '/opt/cli', prefixArgs: [] });
  });
});
