import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Runtime materialization is filesystem-only: a remote pack vendored in the
// repo must never be fetched. Any fetch fails these tests.
vi.mock('../../lib/pack-resolver.js', () => ({
  resolvePack: vi.fn(async () => {
    throw new Error('fetched a remote pack');
  }),
}));

import { resolvePack } from '../../lib/pack-resolver.js';
import { buildSkillSourceId, MATERIALIZED_SKILLS_DIR } from '../discovery.js';
import { materializeWorkspaceSkills } from '../../invoke/skill-bridge.js';

const SOURCE = 'example-org/remote-pack';
const REF = 'a'.repeat(40);

function write(root: string, rel: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

function project(vendored: boolean): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eve-runtime-skills-'));
  write(root, '.eve/manifest.yaml', `project: runtime-skills\nx-eve:\n  packs:\n    - source: ${SOURCE}\n      ref: ${REF}\n`);
  write(root, '.eve/packs.lock.yaml', `packs:\n  - source: ${SOURCE}\n    ref: ${REF}\n`);
  if (vendored) {
    const id = buildSkillSourceId(SOURCE, REF);
    write(root, path.join(MATERIALIZED_SKILLS_DIR, 'index.yaml'), [
      'version: 1',
      'sources:',
      `  - id: ${id}`,
      `    source: ${SOURCE}`,
      `    ref: ${REF}`,
      '    origin: manifest-pack',
      '    source_type: remote',
      '    skills:',
      '      - install_name: alpha',
      '        source_path: skills/alpha',
      '        content_hash: sha256:0',
      `        materialized_path: ${id}/alpha`,
      '',
    ].join('\n'));
    write(root, path.join(MATERIALIZED_SKILLS_DIR, id, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: A vendored skill.\n---\n# Alpha\n');
  }
  return root;
}
describe('runtime skills from a vendored remote pack', () => {
  const roots: string[] = [];
  beforeEach(() => {
    vi.mocked(resolvePack).mockClear();
  });

  afterEach(() => roots.splice(0).forEach((root) => fs.rmSync(root, { recursive: true, force: true })));

  it('materializes the vendored copy without fetching the pack', async () => {
    const root = project(true);
    roots.push(root);
    // The worker's call: the default (symlink) mode.
    const result = await materializeWorkspaceSkills(root);
    expect(resolvePack).not.toHaveBeenCalled();
    expect(result.materialized.map((m) => m.installName ?? m)).toContainEqual(expect.stringContaining('alpha'));
    expect(fs.readFileSync(path.join(root, '.agents/skills/alpha/SKILL.md'), 'utf8')).toContain('name: alpha');
    // Claude Code and pi see the same skill through their bridges.
    expect(fs.readFileSync(path.join(root, '.claude/skills/alpha/SKILL.md'), 'utf8')).toContain('name: alpha');
    expect(fs.readFileSync(path.join(root, '.pi/skills/alpha/SKILL.md'), 'utf8')).toContain('name: alpha');
  });

  it('still resolves (fetches) a remote pack that was not vendored', async () => {
    const root = project(false);
    roots.push(root);
    await expect(materializeWorkspaceSkills(root)).rejects.toThrow('fetched a remote pack');
    expect(resolvePack).toHaveBeenCalledTimes(1);
  });
});
