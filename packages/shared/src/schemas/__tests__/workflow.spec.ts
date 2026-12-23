import { describe, expect, it } from 'vitest';
import { AgentsYamlSchema } from '../agent-config.js';
import { EMPTY_PERMISSIONS_REFUSAL } from '../common.js';
import { ManifestSchema } from '../manifest.js';
import { PipelineDefinitionSchema } from '../pipeline.js';
import { WorkflowDefinitionSchema, WorkflowInvokeRequestSchema, WorkflowStepSchema } from '../workflow.js';
import { getScriptConfig, parseStepExecution } from '../../workflow/step-execution.js';

describe('WorkflowStepSchema', () => {
  it('accepts exactly one agent, script, run, or action execution kind', () => {
    expect(WorkflowStepSchema.safeParse({ agent: { prompt: 'Plan' } }).success).toBe(true);
    expect(WorkflowStepSchema.safeParse({ script: { run: 'echo setup' } }).success).toBe(true);
    expect(WorkflowStepSchema.safeParse({ run: 'echo shorthand' }).success).toBe(true);
    expect(WorkflowStepSchema.safeParse({ action: { type: 'deploy' } }).success).toBe(true);
  });

  it('rejects ambiguous or missing execution kinds', () => {
    const ambiguous = WorkflowStepSchema.safeParse({
      agent: { prompt: 'Plan' },
      script: { run: 'echo setup' },
    });
    expect(ambiguous.success).toBe(false);
    expect(ambiguous.error?.issues.map((issue) => issue.message).join('\n')).toContain('exactly one');

    const missing = WorkflowStepSchema.safeParse({
      name: 'setup',
      env_overrides: { API_KEY: '${secret.API_KEY}' },
    });
    expect(missing.success).toBe(false);
    expect(missing.error?.issues.map((issue) => issue.message).join('\n')).toContain('exactly one');
  });

  it('accepts workflow cross-cutting fields', () => {
    const parsed = WorkflowStepSchema.safeParse({
      name: 'setup',
      depends_on: ['prepare'],
      condition: "prepare.status == 'done'",
      script: { command: 'echo setup', timeout_seconds: 30 },
      requires: { secrets: ['SETUP_TOKEN'] },
      scope: { orgfs: { allow_prefixes: ['/groups/projects/demo/**'] } },
      permissions: ['jobs:read'],
      env_overrides: { SETUP_TOKEN: '${secret.SETUP_TOKEN}' },
      resource_refs: { mode: 'selected', include: ['brief'] },
      git: { ref: 'main' },
      with_apis: ['api'],
      toolchains: ['python'],
    });

    expect(parsed.success).toBe(true);
  });

  it('accepts toolchains on agent, script, and run steps', () => {
    expect(WorkflowStepSchema.safeParse({ agent: { name: 'browser' }, toolchains: ['python', 'browser'] }).success).toBe(true);
    expect(WorkflowStepSchema.safeParse({ script: { run: 'eve-browser-python probe.py' }, toolchains: ['python', 'browser'] }).success).toBe(true);
    expect(WorkflowStepSchema.safeParse({ agent: { name: 'builder' }, toolchains: ['media'] }).success).toBe(true);
    expect(WorkflowStepSchema.safeParse({ script: { run: 'python -m demo' }, toolchains: ['python'] }).success).toBe(true);
    expect(WorkflowStepSchema.safeParse({ run: 'cargo test', toolchains: ['rust'] }).success).toBe(true);
    expect(WorkflowStepSchema.safeParse({ run: 'echo optional', toolchains: [] }).success).toBe(true);
  });

  it('rejects unknown toolchains and workflow action toolchain declarations', () => {
    const unknown = WorkflowStepSchema.safeParse({
      script: { run: 'python -m demo' },
      toolchains: ['rubber'],
    });
    expect(unknown.success).toBe(false);

    const action = WorkflowStepSchema.safeParse({
      action: { type: 'run' },
      toolchains: ['python'],
    });
    expect(action.success).toBe(false);
    expect(action.error?.issues.map((issue) => issue.message).join('\n')).toContain('Workflow action steps do not support toolchains');

    const nestedAction = WorkflowStepSchema.safeParse({
      action: { type: 'run', toolchains: ['python'] },
    });
    expect(nestedAction.success).toBe(false);
    expect(nestedAction.error?.issues.map((issue) => issue.message).join('\n')).toContain('Use top-level step toolchains');
  });
});

describe('WorkflowDefinitionSchema', () => {
  it('preserves workflow-level fields used by invocation', () => {
    const parsed = WorkflowDefinitionSchema.parse({
      inputs: { slug: { from: 'event.payload.slug', default: 'demo' } },
      env: 'sandbox',
      db_access: 'read_only',
      env_overrides: { GLOBAL_TOKEN: '${secret.GLOBAL_TOKEN}' },
      scope: { orgfs: { allow_prefixes: ['/groups/projects/**'] } },
      permissions: ['jobs:read'],
      resource_refs: 'inherit',
      git: { ref: 'main', commit: 'auto' },
      hints: { gates: ['manual-review'] },
      trigger: { manual: {} },
      with_apis: ['api'],
      toolchains: ['python', 'media'],
      steps: [{ agent: { prompt: 'Review' } }],
    });

    expect(parsed.env).toBe('sandbox');
    expect(parsed.git).toEqual({ ref: 'main', commit: 'auto' });
    expect(parsed.hints).toEqual({ gates: ['manual-review'] });
    expect(parsed.trigger).toEqual({ manual: {} });
    expect(parsed.with_apis).toEqual(['api']);
    expect(parsed.toolchains).toEqual(['python', 'media']);
  });

  it('routes manifest workflows through WorkflowDefinitionSchema', () => {
    const valid = ManifestSchema.safeParse({
      name: 'workflow-test',
      workflows: {
        build_context: {
          steps: [{ script: { run: 'echo setup' } }],
        },
      },
    });
    expect(valid.success).toBe(true);

    const invalid = ManifestSchema.safeParse({
      name: 'workflow-test',
      workflows: {
        build_context: {
          steps: [{ agent: { prompt: 'Plan' }, run: 'echo ambiguous' }],
        },
      },
    });
    expect(invalid.success).toBe(false);
  });
});

describe('hints.log', () => {
  const manifest = (workflow: Record<string, unknown>, defaults?: Record<string, unknown>) => ManifestSchema.safeParse({
    name: 'letters',
    workflows: { triage: { steps: [{ agent: { prompt: 'Sort the letters' } }], ...workflow } },
    ...(defaults ? { 'x-eve': { defaults } } : {}),
  });
  const issue = (result: ReturnType<typeof manifest>) => result.error?.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');

  it('accepts lifecycle beside other hints', () => {
    const result = manifest({ hints: { log: 'lifecycle', permission_policy: 'never', max_cost: { currency: 'usd', amount: 2 } } });
    expect(result.success).toBe(true);
    expect(result.data?.workflows?.triage.hints).toEqual({ log: 'lifecycle', permission_policy: 'never', max_cost: { currency: 'usd', amount: 2 } });
  });

  it('refuses any other value, so a misspelt setting never means full logs', () => {
    for (const log of ['lifecyle', 'Lifecycle', 'full', '', null, true, ['lifecycle']]) {
      expect(issue(manifest({ hints: { log } }))).toBe('workflows.triage.hints.log: hints.log takes one value, "lifecycle"; leave it out to keep full logs');
    }
  });

  describe('named where it has no effect', () => {
    const step = (extra: Record<string, unknown>) => ({ steps: [{ agent: { prompt: 'Sort the letters' }, ...extra }] });
    const whole = (extra: Record<string, unknown>) => ManifestSchema.safeParse({ name: 'letters', ...extra });
    const log = 'lifecycle';

    it.each<[string, ReturnType<typeof manifest>]>([
      ['workflows.triage.log', manifest({ log })],
      ['workflows.triage.hint.log', manifest({ hint: { log } })],
      ['workflows.triage.Hints.log', manifest({ Hints: { log } })],
      ['workflows.triage.hints.Log', manifest({ hints: { Log: log } })],
      ['workflows.triage.hints.logs', manifest({ hints: { logs: log } })],
      ['workflows.triage.hints.logging', manifest({ hints: { logging: 'Lifecycle' } })],
      ['workflows.triage.hints.logs', manifest({ hints: { logs: 'lifecyle' } })],
      ['workflows.triage.hints.log_level', manifest({ hints: { log_level: 'none' } })],
      ['workflows.triage.hints.logging', manifest({ hints: { log: 'lifecycle', logging: { level: 'debug' } } })],
      ['workflows.triage.hints.lifecycle', manifest({ hints: { lifecycle: true } })],
      ['workflows.triage.steps.0.log', manifest(step({ log }))],
      ['workflows.triage.steps.0.hint.log', manifest(step({ hint: { log } }))],
      ['workflows.triage.steps.0.hints.log', manifest(step({ hints: { log: 'none' } }))],
      ['workflows.triage.steps.0.agent.log', manifest({ steps: [{ agent: { name: 'sorter', log } }] })],
      ['workflows.triage.steps.0.agent.hints.log', manifest({ steps: [{ agent: { name: 'sorter', hints: { log } } }] })],
      ['workflows.triage.steps.0.script.hints.log', manifest({ steps: [{ script: { run: 'sort', hints: { log } } }] })],
      ['x-eve.defaults.hints.log', manifest({}, { hints: { log } })],
      ['x-eve.defaults.log', manifest({}, { log })],
      ['x-eve.hints.log', whole({ 'x-eve': { hints: { log } } })],
      ['hints.log', whole({ hints: { log } })],
      ['pipelines.nightly.hints.log', whole({ pipelines: { nightly: { hints: { log }, steps: [{ run: 'sort' }] } } })],
      ['pipelines.nightly.steps.0.hints.log', whole({ pipelines: { nightly: { steps: [{ run: 'sort', hints: { log } }] } } })],
    ])('is refused at %s', (path, result) => {
      expect(issue(result)).toBe(`${path}: this has no effect here; to keep content out of the logs, set log: lifecycle in workflows.<name>.hints`);
    });
  });

  it('refuses no other use of the word', () => {
    const result = ManifestSchema.safeParse({
      name: 'letters',
      services: { log: { image: 'acme/log:1', environment: { LOG: 'lifecycle' } } },
      pipelines: { logs: { steps: [{ name: 'log', action: { type: 'run', with: { log: 'lifecycle' } } }] } },
      workflows: {
        log: {
          inputs: { log: { default: 'lifecycle' } },
          hints: { max_tokens: 5, skill_mode: 'log' },
          env_overrides: { LOG: '${secret.LOG}' },
          steps: [
            { name: 'log', script: { run: 'sort', log: 'sorted.txt', log_level: 'debug' }, hints: { max_tokens: 5, logging: { level: 'debug' } } },
            { name: 'lifecycle', depends_on: ['log'], script: { run: 'report', args: { log: 'lifecycle' } } },
          ],
        },
      },
      'x-eve': { defaults: { hints: { max_tokens: 5 }, log: 'verbose' } },
    });
    expect(issue(result)).toBeUndefined();
    expect(result.data?.['x-eve']?.defaults).toEqual({ hints: { max_tokens: 5 }, log: 'verbose' });
  });
});

describe('an empty permissions list', () => {
  const steps = [{ agent: { name: 'sorter' } }];

  it('is refused on a workflow, a step, a pipeline and a run, with what to write instead', () => {
    for (const [path, result] of [
      ['permissions', WorkflowDefinitionSchema.safeParse({ permissions: [], steps })],
      ['steps.0.permissions', WorkflowDefinitionSchema.safeParse({ steps: [{ ...steps[0], permissions: [] }] })],
      ['permissions', PipelineDefinitionSchema.safeParse({ permissions: [], steps: [{ run: 'sort' }] })],
      ['steps.0.permissions', PipelineDefinitionSchema.safeParse({ steps: [{ run: 'sort', permissions: [] }] })],
      ['permissions', WorkflowInvokeRequestSchema.safeParse({ permissions: [] })],
    ] as const) {
      expect(result.error?.issues.map((issue) => [issue.path.join('.'), issue.message])).toEqual([[path, EMPTY_PERMISSIONS_REFUSAL]]);
    }
    expect(EMPTY_PERMISSIONS_REFUSAL).toContain('jobs:read');
  });

  it('is refused on an agent, whose list adds to the defaults', () => {
    const agent = (access: object) => AgentsYamlSchema.safeParse({ version: 1, agents: { sorter: { skill: 'sort', access } } });
    expect(agent({ permissions: [] }).error?.issues.map((issue) => [issue.path.join('.'), issue.message])).toEqual([
      ['agents.sorter.access.permissions', expect.stringMatching(/does not mean none: these are added to the default/)],
    ]);
    expect(agent({ permissions: ['orgdocs:read'] }).success).toBe(true);
    expect(agent({}).success).toBe(true);
  });
});

describe('workflow step execution helper', () => {
  it('parses script object and run shorthand steps', () => {
    expect(getScriptConfig({ script: { run: 'echo setup', timeout_seconds: 30 } })).toEqual({
      command: 'echo setup',
      timeoutSeconds: 30,
      config: { run: 'echo setup', timeout_seconds: 30 },
    });

    expect(parseStepExecution({ run: 'echo shorthand' }, 'setup')).toMatchObject({
      executionType: 'script',
      scriptCommand: 'echo shorthand',
      scriptTimeoutSeconds: null,
    });
  });

  it('parses command-based scripts, agent steps, and action steps', () => {
    expect(parseStepExecution({ script: { command: 'npm test', timeout: 120 } }, 'test')).toMatchObject({
      executionType: 'script',
      scriptCommand: 'npm test',
      scriptTimeoutSeconds: 120,
    });

    expect(parseStepExecution({ agent: { prompt: 'Review' } }, 'review')).toMatchObject({
      executionType: 'agent',
      agentConfig: { prompt: 'Review' },
    });

    expect(parseStepExecution({ action: { type: 'deploy', env_name: 'test' } }, 'deploy')).toMatchObject({
      executionType: 'action',
      actionType: 'deploy',
      actionInput: { env_name: 'test' },
    });
  });
});
