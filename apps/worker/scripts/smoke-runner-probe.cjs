// Preloaded by smoke-runner-bundle.mjs: reports which runner entry
// (main.bundle.js or main.js) the start script loads.
const Module = require('node:module');
const load = Module._load;
Module._load = function (request, parent, isMain) {
  if (parent && /dist[\\/]runner[\\/]start\.js$/.test(parent.filename) && /main(\.bundle)?\.js$/.test(request)) {
    console.log(`smoke-runner-probe: ${request.split(/[\\/]/).pop()}`);
  }
  return load.apply(this, arguments);
};
