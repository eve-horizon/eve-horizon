import type { RefinementCtx } from 'zod';

/**
 * `log: lifecycle` (docs/system/workflows.md, "Private content") has one
 * place: `workflows.<name>.hints`. Anywhere else, or spelt another way, it
 * would be ignored, and the jobs would keep the full logs their author
 * believes they do not. So a manifest that names it elsewhere is refused, and
 * so is any other hint of a workflow that looks like it (`log_level`, `logs`).
 */

/** Maps whose keys are the author's own names: a `log` in one is not this setting. */
const AUTHORS_OWN = new Set(['inputs', 'pipeline_inputs', 'input', 'with', 'args', 'env', 'environment', 'env_overrides']);

const isWorkflowHints = (path: string[]): boolean =>
  path.length === 3 && path[0] === 'workflows' && /^hints?$/i.test(path[2]);

const isSetting = (key: string, value: unknown, path: string[]): boolean =>
  (/^log(s|ging)?$/i.test(key) && typeof value === 'string' && value.trim().toLowerCase() === 'lifecycle')
  || (/^log$/i.test(key) && /^hints?$/i.test(path.at(-1) ?? ''))
  || (/^(log|lifecycle$)/i.test(key) && isWorkflowHints(path));

const isItsPlace = (path: string[]): boolean =>
  path.length === 4 && path[0] === 'workflows' && path[2] === 'hints' && path[3] === 'log';

function misplaced(node: unknown, path: string[] = []): string[][] {
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) => {
    const at = [...path, key];
    if (isSetting(key, value, path)) return isItsPlace(at) ? [] : [at];
    return AUTHORS_OWN.has(key) ? [] : misplaced(value, at);
  });
}

/** Adds an issue for each place a manifest names the setting where it has no effect. */
export function refuseMisplacedLogSetting(manifest: unknown, ctx: RefinementCtx): unknown {
  for (const path of misplaced(manifest)) {
    ctx.addIssue({
      code: 'custom',
      path,
      message: 'this has no effect here; to keep content out of the logs, set log: lifecycle in workflows.<name>.hints',
    });
  }
  return manifest;
}
