#!/usr/bin/env node
// Bundles eve-agent-cli (dist/index.js, the tsc output) into one file,
// dist/index.bundle.js, which bin/eve-agent-cli.js and the worker start.
//
// Every agent job starts this CLI before its harness, inside the runner pod,
// where Node's module resolution is slow (gVisor): the unbundled CLI loads
// about 965 files, nearly all of them from @eve/shared, the bundle one.
import { build } from 'esbuild';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = join(root, 'dist/index.bundle.js');

await build({
  entryPoints: [join(root, 'dist/index.js')],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  minify: true,
  keepNames: true,
  legalComments: 'eof',
  // Never reached from the CLI; kept out so the bundle has no native or optional modules.
  external: ['@kubernetes/client-node', 'pg-native'].flatMap((name) => [name, `${name}/*`]),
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
  throw new Error('eve-agent-cli bundle: the bundle still requires the built-in punycode');
}

console.log(`eve-agent-cli bundle: dist/index.bundle.js (${(statSync(outfile).size / 1e6).toFixed(1)} MB)`);
