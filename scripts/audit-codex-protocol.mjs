import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import ts from "typescript";

// Read only the method inventory and the field contracts consumed by this bridge.
const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
if (!args.includes("--schema") || !args.includes("--baseline")) {
  throw new Error("Usage: node scripts/audit-codex-protocol.mjs --schema DIR --baseline FILE [--write --source DESCRIPTION]");
}
const schemaDir = option("--schema");
const baselinePath = option("--baseline");
const digest = crypto.createHash("sha256");
const printer = ts.createPrinter({ removeComments: true });
function declaration(file) {
  const absolute = path.join(schemaDir, `${file}.ts`);
  if (!fs.existsSync(absolute)) return undefined;
  const text = fs.readFileSync(absolute, "utf8");
  digest.update(file).update("\0").update(text);
  const source = ts.createSourceFile(absolute, text, ts.ScriptTarget.Latest, true);
  return { source, type: source.statements.find(ts.isTypeAliasDeclaration)?.type };
}
const normalized = (node, source) => printer.printNode(ts.EmitHint.Unspecified, node, source).replace(/\s+/g, " ").trim();
const nameOf = (node) => ts.isStringLiteral(node) ? node.text : node.getText();
const variants = (type) => ts.isUnionTypeNode(type) ? type.types : [type];
const methods = {};
for (const [direction, file] of Object.entries({ client_request: "ClientRequest", server_request: "ServerRequest", server_notification: "ServerNotification" })) {
  const parsed = declaration(file);
  if (!parsed?.type) throw new Error(`Missing required schema: ${file}`);
  methods[direction] = variants(parsed.type).map((variant) => {
    const method = variant.members?.find((member) => member.name && nameOf(member.name) === "method");
    return method?.type && ts.isLiteralTypeNode(method.type) && ts.isStringLiteral(method.type.literal) ? method.type.literal.text : undefined;
  }).filter(Boolean).sort();
  if (!methods[direction].length) throw new Error(`No methods parsed from ${file}`);
}
const contracts = {};
for (const file of ["MessagePhase", "v2/AgentMessageDelivery", "v2/AsyncUserInputQuestion", "v2/ToolRequestUserInputParams", "v2/Turn", "v2/TurnStatus", "v2/TurnError", "v2/ErrorNotification", "v2/ThreadGoalSetParams", "v2/ThreadGoalClearParams", "v2/ThreadResumeResponse", "v2/ThreadSettings", "v2/Model", "v2/CommandExecutionRequestApprovalParams", "v2/CurrentTimeReadParams", "v2/CurrentTimeReadResponse"]) {
  const parsed = declaration(file);
  contracts[file] = parsed?.type ? normalized(parsed.type, parsed.source) : null;
}
for (const file of [
  "InitializeCapabilities", "v2/CommandExecutionApprovalKind", "v2/CommandExecutionApprovalDecision",
  "v2/ToolRequestUserInputQuestion", "v2/ToolRequestUserInputOption", "v2/ToolRequestUserInputResponse",
  "v2/ToolRequestUserInputAnswer", "v2/ThreadItemEntry", "v2/AgentMessageModeration", "v2/AgentMessageDisplay",
  "v2/UserInput", "v2/TurnStartParams", "v2/TurnSteerParams", "ImageGenerationItem",
  "v2/ThreadEnvironment", "v2/ThreadItemsReadParams", "v2/ThreadItemsReadResponse", "SleepItem", "v2/SubAgentActivityKind",
  "v2/ThreadListEntry", "v2/ModelListChangedNotification", "v2/ThreadImagesReadParams", "v2/ThreadImagesReadResponse",
]) {
  const parsed = declaration(file);
  contracts[file] = parsed?.type ? normalized(parsed.type, parsed.source) : null;
}

// Resolve intersections, parenthesized unions and imported payload types.
// A discriminant can select multiple shapes (e.g. result vs fileId).
const itemPath = path.resolve(schemaDir, "v2/ThreadItem.ts");
const program = ts.createProgram([itemPath], {
  strict: true, skipLibCheck: true, types: [], moduleResolution: ts.ModuleResolutionKind.Bundler,
  module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext,
});
const alias = program.getSourceFile(itemPath)?.statements.find(ts.isTypeAliasDeclaration);
if (!alias) throw new Error("Missing required schema: v2/ThreadItem");
const checker = program.getTypeChecker();
const type = checker.getTypeAtLocation(alias);
const branches = type.isUnion() ? type.types : [type];
for (const kind of ["agentMessage", "imageGeneration"]) {
  const shapes = branches.filter((branch) => {
    const key = branch.getProperty("type");
    return key && checker.getTypeOfSymbolAtLocation(key, alias).value === kind;
  }).map((branch) => {
    const fields = branch.getProperties().map((field) => {
      const value = checker.getTypeOfSymbolAtLocation(field, alias);
      const optional = field.flags & ts.SymbolFlags.Optional ? "?" : "";
      const valueType = checker.typeToString(value, undefined, ts.TypeFormatFlags.NoTruncation);
      return `${field.name}${optional}: ${valueType}`;
    });
    return `{ ${fields.join("; ")}; }`;
  });
  if (!shapes.length) throw new Error(`Missing required variant: v2/ThreadItem.${kind}`);
  contracts[`v2/ThreadItem.${kind}`] = shapes.sort().join(" | ");
}
for (const src of program.getSourceFiles().filter(s => !s.isDeclarationFile).sort((a, b) => a.fileName.localeCompare(b.fileName))) {
  digest.update(path.relative(schemaDir, src.fileName).split(path.sep).join("/")).update("\0").update(src.text);
}
const snapshot = { source: args.includes("--source") ? option("--source") : schemaDir, capturedAt: new Date().toISOString().slice(0, 10), sourceDigest: digest.digest("hex"), methods, contracts };
if (args.includes("--write")) {
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(baselinePath, JSON.stringify(snapshot, null, 2) + "\n");
  console.log(`Wrote ${baselinePath}`);
} else {
  const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  const changes = [];
  for (const direction of Object.keys(methods)) {
    for (const method of methods[direction]) if (!baseline.methods[direction].includes(method)) changes.push(`added ${direction}: ${method}`);
    for (const method of baseline.methods[direction]) if (!methods[direction].includes(method)) changes.push(`removed ${direction}: ${method}`);
  }
  for (const key of Object.keys(contracts)) if (contracts[key] !== baseline.contracts[key]) changes.push(`changed contract: ${key}`);
  console.log(JSON.stringify({ baseline: baseline.source, changes }, null, 2));
  if (changes.length) process.exitCode = 1;
}
