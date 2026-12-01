# Skills System

Eve Horizon now has a public split between developer skills and runtime skills.
Both still use OpenSkills `SKILL.md` content, but they are sourced and
materialized differently.

- **Developer skills** come from manifest AgentPacks and root `skills.txt`, and
  are refreshed with `eve skills install`
- **Runtime skills** live in `.eve/manifest.yaml`, are pinned by `.eve/packs.lock.yaml`, and are materialized with `eve skills materialize`

## Overview

Skills use Anthropic's SKILL.md format and follow progressive disclosure:
- **Metadata** (name, description) is always available
- **Instructions** (SKILL.md body) are loaded when the skill is invoked
- **Resources** (references/, scripts/, assets/) are loaded as needed

Runtime materialization writes canonical skills to `.agents/skills/`, bridges
Claude to `.claude/skills`, and bridges Pi to `.pi/skills`. External manifest
packs are vendored into `.eve/materialized-skills/` so runtime startup remains
filesystem-only.

When listing local paths in `skills.txt`, use explicit prefixes (`./`, `../`, `/`, or `~`) to avoid ambiguity with `org/repo` identifiers.

## Directory Structure

```
your-repo/
├── skillpacks/              # Tracked skill sources (repo-local)
│   └── my-pack/
│       └── pr-review/
│           ├── SKILL.md
│           └── references/
├── skills.txt               # Manifest of skill sources
├── .agents/
│   └── skills/              # Generated: linked by Eve in a job, installed by `eve skills install` locally (gitignored)
├── .claude/
│   └── skills -> ../.agents/skills  # Symlink when possible (gitignored)
├── AGENTS.md                # Optional repo-managed index (not auto-generated)
└── .gitignore               # Includes .agents/skills/ and .claude/skills/
```

In this repo, dev-only packs live under `private-eve-dev-skills/`.

## Workflow

### Developer Skills

Use the install path for local coding agents working on the repo:

```bash
eve skills install
```

This command processes `.eve/manifest.yaml` AgentPacks first, then
`skills.txt`. Remote AgentPacks require a ref and matching
`.eve/packs.lock.yaml` entry. The CLI resolves that exact revision into its
pack cache and passes the resolved local skill directories to the upstream
`skills` CLI; it does not ask the installer to follow the remote default
branch. Private-skill paths are excluded unless the source explicitly targets
`private-skills`, and a manifest-pack installer failure fails the command.

The default install targets are Claude Code, Codex, Gemini CLI, and Pi.
`x-eve.install_agents` or a pack-level `install_agents` overrides that list.
The `skills` CLI must be available on `PATH`.

### Runtime Skills

Use the fast path for Eve jobs and runtime provisioning:

```bash
eve skills materialize manifest
eve skills materialize skills.txt
```

`eve skills materialize manifest` resolves runtime skills from
`.eve/manifest.yaml` and `.eve/packs.lock.yaml` without invoking `skills add`
for manifest-local or vendored manifest-remote sources.

`eve skills materialize skills.txt` is the fast deterministic path for **local**
`skills.txt` entries only. Remote `skills.txt` sources stay on `eve skills install`.

Runtime now materializes skills before `.eve/hooks/on-clone.sh` runs. The hook
no longer installs skills itself.

### Fast job starts

Skills should cost a job almost nothing. Before any hook runs, Eve links (or
copies) the job's runtime skills into `.agents/skills/` from files already in
the checkout. To keep it that way:

1. **Declare what jobs need as AgentPacks** in `.eve/manifest.yaml`
   (`x-eve.packs`) and commit `.eve/packs.lock.yaml` (`eve project sync`
   writes it). In the default `skill_mode: runtime`, a fresh workspace gets
   exactly these packs (a reused one also keeps skills from earlier runs). A pack keeps each skill at `skills/<name>/SKILL.md`; the simplest is
   a local pack in the repo (`- source: ./packs/my-pack`).
2. **Vendor remote packs.** Run `eve skills materialize manifest` and commit
   `.eve/materialized-skills/`. Jobs read that copy and never fetch; a remote
   pack that is not vendored fails the job with a message saying to vendor
   it. Re-run after changing a pack's `ref`.
3. **Never install skills in `.eve/hooks/on-clone.sh` or in a job.**
   `eve skills install` is the developer command: it re-resolves every
   source, fetches remote ones and installs each through the `skills` CLI. In
   a sandboxed runner that adds 15 seconds or more to every job before the agent
   starts.
4. **Keep `skills.txt` for developers.** Remote `skills.txt` sources (such as
   `eve-horizon/eve-skillpacks`) never reach jobs; local ones reach jobs only
   in `skill_mode: software-engineering`. eve-skillpacks keeps its skills
   outside a `skills/` directory, so it cannot be used as a pack: to give jobs
   one of its skills, copy it into a local pack
   (`packs/<pack>/skills/<name>/`).
5. **Tell agents.** If `AGENTS.md` says "run `eve skills install` first", add
   "in an Eve job (`EVE_JOB_ID` is set) skip it: the job's skills are already
   in `.agents/skills/`, and `skills.txt` skills are not there".

Each job logs a `skills_materialized` event (shown by `eve job follow`) with
how many runtime skills it got and how long that took.

### Invoking Skills

Agents invoke skills via CLI:

```bash
skill read <skill-name>
```

This outputs the skill's SKILL.md content along with the base directory for resolving bundled resources.

## SKILL.md Format

```markdown
---
name: my-skill
description: Brief description of what this skill does
---

# My Skill

Instructions in imperative form (not second-person).

## When to Use

Load this skill when...

## Instructions

To accomplish X:
1. Step one
2. Step two

See references/guide.md for details.
```

### Guidelines

- **name**: Required, hyphen-case identifier
- **description**: Required, 1-2 sentence summary
- **Body**: Imperative form ("To do X, execute Y"), not "You should..."
- **Size**: Keep SKILL.md under 5,000 words; move details to references/

## Bundled Resources

| Directory | Purpose | Loaded |
|-----------|---------|--------|
| `references/` | Detailed documentation | On demand |
| `scripts/` | Executable utilities | Never (executed via CLI) |
| `assets/` | Templates, images | Never (used by scripts) |

## Search Priority

The skills CLI searches in this order (first match wins):
1. `./.agents/skills/` (project universal)
2. `~/.agents/skills/` (global universal)
3. `./.claude/skills/` (project Claude-specific)
4. `~/.claude/skills/` (global Claude-specific)

Project skills shadow global skills with the same name.

## Integration with Eve Horizon

When a job runs:
1. Worker clones the repository
2. Worker or agent-runtime materializes runtime skills before hooks
3. `.eve/hooks/on-clone.sh` runs with skills already present
4. Harness reads skills directly from `.agents/skills/`

Default runtime behavior is manifest-driven. Worker software-engineering jobs
may opt into a manifest `skill_mode` that also includes repo-local `skills.txt`
sources.

## Migration from Skill Packs

If you previously used `EVE_SKILL_PACK_ROOTS`:

1. Move skill pack contents to a repo-local pack path (e.g., `skillpacks/` or `private-eve-dev-skills/`)
2. Add each source to `skills.txt`
3. Run `eve skills install` to refresh developer installs

To move skills jobs need into AgentPacks, `eve migrate skills-to-packs` prints
a starting `x-eve.packs` fragment from `skills.txt`:

```bash
eve migrate skills-to-packs
```

Keep only entries that are real packs: sources that keep each skill at
`skills/<name>/SKILL.md`, with a 40-character `ref` for remote ones.
Repositories that keep skills elsewhere, such as `eve-horizon/eve-skillpacks`,
cannot be packs; leave them in `skills.txt` for developers and copy any skill
jobs need into a local pack. Then run `eve project sync`, vendor remote packs,
and keep `skills.txt` for developer skills.

## Examples

### Creating a Custom Skill

```bash
mkdir -p skillpacks/my-pack/my-skill
cat > skillpacks/my-pack/my-skill/SKILL.md << 'EOF'
---
name: my-skill
description: Handles X when user asks about Y
---

# My Skill

To accomplish X:
1. Check the configuration in `config/`
2. Apply the standard patterns from references/patterns.md
3. Validate the output

## References

- `references/patterns.md` - Standard patterns to apply
EOF

eve skills install
git add skillpacks/my-pack/my-skill skills.txt
git commit -m "Add my-skill"
```
