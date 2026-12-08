#!/usr/bin/env node
// CI smoke test for the bundled runner: start it as a runner pod does
// (dist/runner/start.js), wait for /health, check that a submit without the
// pod's key is refused, and check the bundle (not the module graph) is what
// ran. Run after `pnpm build`: node apps/worker/scripts/smoke-runner-bundle.mjs
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const worker = join(dirname(fileURLToPath(import.meta.url)), '..');
const fail = (message) => { console.error(`smoke-runner-bundle: ${message}`); process.exit(1); };
if (!existsSync(join(worker, 'dist/runner/main.bundle.js'))) fail('dist/runner/main.bundle.js is missing (run pnpm build)');

const port = 4900 + Math.floor(Math.random() * 90);
const child = spawn(process.execPath, [
  // Report which runner entry was loaded, before it starts.
  '--require', join(worker, 'scripts/smoke-runner-probe.cjs'),
  '--disable-sigusr1', 'dist/runner/start.js',
], {
  cwd: worker,
  // No platform credential, as in a runner pod; the self-check and the
  // environ-protection check are not what this tests.
  env: { PATH: process.env.PATH, HOME: process.env.HOME, WORKER_PORT: String(port), EVE_REQUIRE_ENVIRON_PROTECTION: 'false' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
child.stdout.on('data', (d) => { output += d; });
child.stderr.on('data', (d) => { output += d; });

const started = Date.now();
let healthy = false;
while (Date.now() - started < 30_000 && child.exitCode === null) {
  try {
    healthy = (await fetch(`http://127.0.0.1:${port}/health`)).ok;
    if (healthy) break;
  } catch { /* not listening yet */ }
  await delay(100);
}
try {
  if (!healthy) fail(`no /health within 30 s\n${output.slice(-2000)}`);
  const bootMs = Date.now() - started;
  const submit = await fetch(`http://127.0.0.1:${port}/runner/submit`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  if (submit.status !== 401 && submit.status !== 403) fail(`a submit without the pod key got ${submit.status}, not 401/403`);
  if (!output.includes('smoke-runner-probe: main.bundle.js')) fail(`the bundle was not what ran\n${output.slice(-2000)}`);
  console.log(`smoke-runner-bundle: ok (bundle loaded, /health in ${bootMs} ms, keyless submit ${submit.status})`);
} finally {
  child.kill('SIGTERM');
}
