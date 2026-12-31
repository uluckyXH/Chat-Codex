// Run in a fresh process with a compiled CLI path and a disposable working directory.
// The loader catches ESM imports; the cache covers SDK loads through createRequire.
import assert from "node:assert/strict";
import * as modules from "node:module";
import { pathToFileURL } from "node:url";

const [, , cli, ...args] = process.argv;
const require = modules.createRequire(cli);
const sdkPath = require.resolve("@larksuiteoapi/node-sdk");
const info = ["-h", "help", "--help", "-v", "--version", "version"].includes(args[0]);
function resolve(name, context, next) {
  if (["ink", "@inkjs/ui", "react", "react/jsx-runtime", "@larksuiteoapi/node-sdk"].includes(name)
      || (info && name.endsWith("/cli-main.js"))) {
    throw new Error("Unexpected eager import: " + name);
  }
  return next(name, context);
}
if (modules.registerHooks) modules.registerHooks({ resolve });
else {
  // Node 22 before registerHooks runs ESM hooks in a separate realm.
  modules.register("data:text/javascript," + encodeURIComponent(`const info = ${info}; export ${resolve}`));
}
process.argv = [process.execPath, cli, ...args];
await import(pathToFileURL(cli).href);
assert.equal(require.cache[sdkPath], undefined, "Unexpected eager Feishu SDK");
