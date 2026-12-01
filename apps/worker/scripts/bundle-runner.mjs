#!/usr/bin/env node
// Bundles the runner entrypoint (dist/runner/main.js, the tsc output, so
// decorator metadata is already emitted) into one file,
// dist/runner/main.bundle.js, which runner pods start (dist/runner/start.js).
//
// Why: runner pods run under gVisor, where Node's module resolution (a
// handful of stat/lstat/readlink calls per require, multiplied by pnpm's
// symlinked node_modules) is the bulk of a cold runner's boot. Measured on a
// GKE Sandbox node: the runner's ~1,750-module graph booted in 8.5-10.7 s,
// the bundle in 2.5-2.7 s; four booting at once, 71 s each against 11-12.6 s.
//
// Externals are the optional packages Nest and Fastify require only when a
// feature is used (the runner uses none of them), native or platform-only
// modules, and the Kubernetes client, which the runner never loads (the
// worker does, lazily, from node_modules).
import { build } from 'esbuild';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(root, 'dist/runner/main.js');
const outfile = join(root, 'dist/runner/main.bundle.js');

const external = [
  '@nestjs/microservices', '@nestjs/websockets', '@nestjs/platform-express',
  'class-transformer', 'class-validator',
  '@fastify/static', '@fastify/view',
  '@kubernetes/client-node',
  'kerberos', '@mongodb-js/zstd', 'snappy', 'aws4', 'pg-native', 'fsevents', 'cpu-features', 'ssh2',
].flatMap((name) => [name, `${name}/*`]);

await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  minify: true,
  // Class and function names stay readable in logs and stack traces.
  keepNames: true,
  legalComments: 'eof',
  external,
  // Node prints a deprecation warning (DEP0040) when code outside
  // node_modules loads the built-in punycode, and everything in a bundle is
  // outside node_modules. A harness run's stderr becomes the job's error
  // text, so the userland package stands in (same API). It resolves from
  // this package (absWorkingDir), where it is a devDependency.
  alias: { punycode: 'punycode/' },
  absWorkingDir: root,
  logLevel: 'warning',
});

if (/require\(["'](node:)?punycode["']\)/.test(readFileSync(outfile, 'utf8'))) {
  throw new Error('bundle-runner: the bundle still requires the built-in punycode');
}

const mb = (statSync(outfile).size / 1e6).toFixed(1);
console.log(`bundle-runner: dist/runner/main.bundle.js (${mb} MB)`);
