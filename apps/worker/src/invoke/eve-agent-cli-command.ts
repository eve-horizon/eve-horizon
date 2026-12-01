import * as fs from 'fs/promises';
import * as path from 'path';

export interface EveAgentCliCommand {
  binary: string;
  prefixArgs: string[];
}

/**
 * How the worker, or a runner pod, starts eve-agent-cli:
 * EVE_AGENT_CLI_PATH when set; else the bundled CLI (dist/index.bundle.js),
 * which in a runner pod (gVisor) starts in a fraction of the time its
 * ~965-file module graph takes (scripts/bundle.mjs); else dist/index.js (a
 * build without the bundle, or EVE_AGENT_CLI_UNBUNDLED=1); else
 * eve-agent-cli from PATH.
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
  const candidates = env.EVE_AGENT_CLI_UNBUNDLED === '1' ? ['index.js'] : ['index.bundle.js', 'index.js'];
  for (const file of candidates) {
    try {
      await fs.stat(path.join(distDir, file));
      return { binary: nodeBinary, prefixArgs: [path.join(distDir, file)] };
    } catch {
      // try the next
    }
  }
  return { binary: 'eve-agent-cli', prefixArgs: [] };
}
