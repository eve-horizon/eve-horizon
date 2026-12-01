#!/usr/bin/env node
// The bundled CLI (dist/index.bundle.js, scripts/bundle.mjs) when the build
// made one; dist/index.js otherwise, or with EVE_AGENT_CLI_UNBUNDLED=1.
const { existsSync } = require('node:fs');
const { join } = require('node:path');

const bundle = join(__dirname, '../dist/index.bundle.js');
require(process.env.EVE_AGENT_CLI_UNBUNDLED !== '1' && existsSync(bundle) ? bundle : '../dist/index.js');
