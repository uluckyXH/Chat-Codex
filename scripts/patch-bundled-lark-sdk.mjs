import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootPackage = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8"));
const axiosOverride = rootPackage.overrides?.axios;
if (typeof axiosOverride !== "string") throw new Error("Expected a string axios override for the bundled Lark SDK.");
const wsOverride = rootPackage.overrides?.ws;
if (typeof wsOverride !== "string") throw new Error("Expected a string ws override for the bundled Lark SDK.");
const packagePath = path.resolve(__dirname, "../node_modules/@larksuiteoapi/node-sdk/package.json");

if (!fs.existsSync(packagePath)) {
  throw new Error(`Cannot patch bundled Lark SDK metadata: ${packagePath} does not exist.`);
}

const packageJson = JSON.parse(fs.readFileSync(packagePath, "utf8"));
// npm pack includes files from node_modules, even if only shrinkwrap was updated.
const lock = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../npm-shrinkwrap.json"), "utf8"));
const installedWs = createRequire(packagePath)("ws/package.json").version;
if (installedWs !== lock.packages["node_modules/ws"].version) {
  throw new Error(`Bundled ws@${installedWs} does not match npm-shrinkwrap.json. Run npm ci before packing.`);
}
packageJson.dependencies = {
  ...packageJson.dependencies,
  axios: axiosOverride,
  ws: wsOverride,
};

fs.writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
