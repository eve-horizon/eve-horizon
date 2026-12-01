/**
 * What a runner pod starts (RUNNER_CONTAINER_ARGS): the bundled runner,
 * dist/runner/main.bundle.js, which boots several times faster under gVisor
 * than the module graph it is made from (scripts/bundle-runner.mjs). A build
 * without the bundle (tsc alone, in development), or EVE_RUNNER_UNBUNDLED=1
 * (readable stack traces when debugging), starts dist/runner/main.js.
 *
 * The bundle loads with V8's compile cache in dist/runner/.compile-cache,
 * which the image build fills (apps/worker/Dockerfile) and which is
 * read-only at run time: a boot skips compiling the bundle (under gVisor,
 * one runner starts about 30% faster and four at once about 55%). Without
 * the directory, or where it cannot be created, this does nothing.
 */
/* eslint-disable @typescript-eslint/no-require-imports */
import { existsSync } from 'node:fs';
import { enableCompileCache } from 'node:module';
import { join } from 'node:path';

const bundle = join(__dirname, 'main.bundle.js');
if (process.env.EVE_RUNNER_UNBUNDLED !== '1' && existsSync(bundle)) {
  enableCompileCache?.(join(__dirname, '.compile-cache'));
  require(bundle);
} else {
  require('./main.js');
}
