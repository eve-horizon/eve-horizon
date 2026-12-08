#!/usr/bin/env node
// The bundled CLI (dist/index.bundle.js, scripts/bundle.mjs) when the build
// made one, loaded with V8's compile cache in dist/.compile-cache (the image
// build fills it as `node` and leaves it root-owned and read-only, so a start
// can skip compiling the bundle); dist/index.js otherwise, or with
// EVE_AGENT_CLI_UNBUNDLED=1.
const { existsSync } = require('node:fs');
const { join } = require('node:path');

const bundle = join(__dirname, '../dist/index.bundle.js');
if (process.env.EVE_AGENT_CLI_UNBUNDLED !== '1' && existsSync(bundle)) {
  require('node:module').enableCompileCache?.(join(__dirname, '../dist/.compile-cache'));
  require(bundle);
} else {
  require('../dist/index.js');
}
