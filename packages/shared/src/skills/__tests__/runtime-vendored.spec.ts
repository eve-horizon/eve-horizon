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
import { buildSkillSourceId, MATERIALIZED_SKILLS_DIR, resolveManifestSkillSources } from '../discovery.js';
import { materializeWorkspaceSkills } from '../../invoke/skill-bridge.js';

const SOURCE = 'example-org/remote-pack';
const REF = 'a'.repeat(40);

function write(root: string, rel: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

function project(vendored: boolean, skill: { install_name?: string; materialized_path?: string; writeSkill?: boolean } = {}): string {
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
      `      - install_name: ${skill.install_name ?? 'alpha'}`,
      '        source_path: skills/alpha',
      '        content_hash: sha256:0',
      `        materialized_path: ${skill.materialized_path ?? `${id}/alpha`}`,
      '',
    ].join('\n'));
    if (skill.writeSkill !== false) {
      write(root, path.join(MATERIALIZED_SKILLS_DIR, id, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: A vendored skill.\n---\n# Alpha\n');
    }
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
    expect(result.materialized.map((m) => m.installName)).toEqual(['alpha']);
    expect(fs.readFileSync(path.join(root, '.agents/skills/alpha/SKILL.md'), 'utf8')).toContain('name: alpha');
    // Claude Code and pi see the same skill through their bridges.
    expect(fs.readFileSync(path.join(root, '.claude/skills/alpha/SKILL.md'), 'utf8')).toContain('name: alpha');
    expect(fs.readFileSync(path.join(root, '.pi/skills/alpha/SKILL.md'), 'utf8')).toContain('name: alpha');
  });

  it('refuses a remote pack that was not vendored, without fetching it', async () => {
    const root = project(false);
    roots.push(root);
    await expect(materializeWorkspaceSkills(root)).rejects.toThrow(/Missing vendored runtime skills .*eve skills materialize manifest/);
    expect(resolvePack).not.toHaveBeenCalled();
  });

  it('refuses an index entry whose install name leaves the agent folders, and deletes nothing', async () => {
    const root = project(true, { install_name: '../../victim' });
    roots.push(root);
    fs.mkdirSync(path.join(root, 'victim'));
    fs.writeFileSync(path.join(root, 'victim', 'keep.txt'), 'keep');
    await expect(materializeWorkspaceSkills(root)).rejects.toThrow(/Invalid vendored skill/);
    expect(fs.readFileSync(path.join(root, 'victim', 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('refuses an index entry whose path leaves the vendored pack', async () => {
    const root = project(true, { materialized_path: '../../outside' });
    roots.push(root);
    await expect(materializeWorkspaceSkills(root)).rejects.toThrow(/Invalid vendored skill/);
  });

  it('says how to fix a vendored skill that is missing', async () => {
    const root = project(true, { writeSkill: false });
    roots.push(root);
    await expect(materializeWorkspaceSkills(root)).rejects.toThrow(/missing or invalid.*eve skills materialize manifest/);
  });

  it('reads the vendored copy only when asked for runtime mode', async () => {
    const root = project(true);
    roots.push(root);
    await expect(resolveManifestSkillSources(root, {})).rejects.toThrow('fetched a remote pack');
    expect(resolvePack).toHaveBeenCalledTimes(1);
  });

  it('accepts a relative project root', async () => {
    const root = project(true);
    roots.push(root);
    const result = await materializeWorkspaceSkills(path.relative(process.cwd(), root));
    expect(result.materialized.map((m) => m.installName)).toEqual(['alpha']);
  });

  it('fetches as before outside runtime mode (vendoring reads the pack fresh)', async () => {
    const root = project(true);
    roots.push(root);
    await expect(resolveManifestSkillSources(root, { runtimeOnly: false })).rejects.toThrow('fetched a remote pack');
    expect(resolvePack).toHaveBeenCalledTimes(1);
  });
});
