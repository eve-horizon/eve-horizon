import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { HarnessInvocation } from '../types/harness.js';
import { runGit } from './git-utils.js';
import { keepsLifecycleOnly } from './log-lifecycle.js';

/**
 * Remove what a harness wrote into its config directory in the checkout
 * (`.agent/harnesses/`): Codex keeps its session transcripts there. Files the
 * repository tracks stay. For a job that keeps its lifecycle only, this runs
 * before the commit policy, which adds every new file.
 */
export async function dropHarnessState(repoPath: string): Promise<void> {
  await runGit(['clean', '-ffdxq', '--', '.agent/harnesses'], { cwd: repoPath });
}

/**
 * Clean only an executor-owned attempt directory, after git policies and
 * release hooks. A job that keeps its lifecycle only is always cleaned.
 */
export async function cleanupAttemptWorkspace(
  invocation: HarnessInvocation,
  succeeded: boolean,
  config: { WORKSPACE_ROOT: string; EVE_CLEANUP_WORKSPACE_ON_SUCCESS: boolean; EVE_CLEANUP_WORKSPACE_ON_FAILURE: boolean },
): Promise<void> {
  if (invocation.workspace?.mode === 'session' || !invocation.workspacePath) return;
  const clean = succeeded ? config.EVE_CLEANUP_WORKSPACE_ON_SUCCESS : config.EVE_CLEANUP_WORKSPACE_ON_FAILURE;
  if (!clean && !keepsLifecycleOnly(invocation)) return;
  const root = path.resolve(config.WORKSPACE_ROOT);
  const workspace = path.resolve(invocation.workspacePath);
  if (workspace === root || !workspace.startsWith(root + path.sep)) return;
  try {
    const realRoot = await fs.realpath(root);
    const realWorkspace = await fs.realpath(workspace);
    // Reject symlink aliases, including aliases to another attempt under the same root.
    if (realWorkspace !== path.join(realRoot, path.relative(root, workspace))) return;
    await fs.rm(realWorkspace, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    console.warn(`[workspace] Failed to clean attempt workspace ${workspace}:`, error instanceof Error ? error.message : String(error));
  }
}
