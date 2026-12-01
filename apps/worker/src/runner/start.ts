/**
 * What a runner pod starts (RUNNER_CONTAINER_ARGS): the bundled runner,
 * dist/runner/main.bundle.js, which boots several times faster under gVisor
 * than the module graph it is made from (scripts/bundle-runner.mjs). A build
 * without the bundle (tsc alone, in development), or EVE_RUNNER_UNBUNDLED=1
 * (readable stack traces when debugging), starts dist/runner/main.js.
 */
/* eslint-disable @typescript-eslint/no-require-imports */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const bundle = join(__dirname, 'main.bundle.js');
if (process.env.EVE_RUNNER_UNBUNDLED !== '1' && existsSync(bundle)) {
  require(bundle);
} else {
  require('./main.js');
}
