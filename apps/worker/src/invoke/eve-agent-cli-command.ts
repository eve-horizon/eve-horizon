import * as fs from 'fs/promises';
import * as path from 'path';

export interface EveAgentCliCommand {
  binary: string;
  prefixArgs: string[];
}

/**
 * How the worker, or a runner pod, starts eve-agent-cli:
 * EVE_AGENT_CLI_PATH when set; else, when the build made the bundle
 * (dist/index.bundle.js, scripts/bundle.mjs), the CLI's bin script, which
 * loads the bundle with its compile cache (a start under gVisor takes a
 * fraction of the ~965-file module graph's time); else dist/index.js (no
 * bundle, or EVE_AGENT_CLI_UNBUNDLED=1); else eve-agent-cli from PATH.
 */
export async function resolveEveAgentCliCommand(
  env: NodeJS.ProcessEnv = process.env,
  // packages/eve-agent-cli/dist, from the worker's working directory (apps/worker)
  distDir: string = path.resolve(process.cwd(), '..', '..', 'packages', 'eve-agent-cli', 'dist'),
  nodeBinary: string = process.execPath,
): Promise<EveAgentCliCommand> {
  if (env.EVE_AGENT_CLI_PATH) {
    return { binary: env.EVE_AGENT_CLI_PATH, prefixArgs: [] };
  }
  const bundled = env.EVE_AGENT_CLI_UNBUNDLED !== '1' && (await exists(path.join(distDir, 'index.bundle.js')));
  const candidates = bundled
    ? [path.join(distDir, '..', 'bin', 'eve-agent-cli.js'), path.join(distDir, 'index.bundle.js')]
    : [path.join(distDir, 'index.js')];
  for (const file of candidates) {
    if (await exists(file)) return { binary: nodeBinary, prefixArgs: [file] };
  }
  return { binary: 'eve-agent-cli', prefixArgs: [] };
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.stat(file);
    return true;
  } catch {
    return false;
  }
}
