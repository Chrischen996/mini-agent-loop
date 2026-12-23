import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporaryRoot = await mkdtemp(path.join(root, ".sdk-package-smoke-"));

try {
  const builtEntry = path.join(root, "dist/index.js");
  const declarations = path.join(root, "dist/types/index.d.ts");
  await readFile(builtEntry);
  await readFile(declarations);

  const packageDirectory = path.join(temporaryRoot, "packed");
  const consumerDirectory = path.join(temporaryRoot, "consumer");
  const installedPackage = path.join(
    consumerDirectory,
    "node_modules/@krischen99999/mini-agent-loop",
  );
  await mkdir(packageDirectory, { recursive: true });
  await mkdir(installedPackage, { recursive: true });
  execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", packageDirectory], {
    cwd: root,
    stdio: "inherit",
  });
  const [archiveName] = await readdir(packageDirectory);
  assert.ok(archiveName, "npm pack did not create an archive");
  execFileSync("tar", ["-xzf", path.join(packageDirectory, archiveName), "-C", installedPackage, "--strip-components=1"]);

  const runtimeConsumer = path.join(consumerDirectory, "consumer.mjs");
  await writeFile(runtimeConsumer, `
import assert from "node:assert/strict";
import {
  PermissionManager,
  SubagentTaskRegistry,
  createSubagentTaskId,
  runAgentLoop,
  submitAsyncBatch,
} from "@krischen99999/mini-agent-loop";

assert.equal(new PermissionManager().getMode(), "plan");
assert.equal(typeof SubagentTaskRegistry, "function");
assert.match(createSubagentTaskId(), /^sub_[a-f0-9-]{36}$/i);
assert.equal(typeof runAgentLoop, "function");
assert.equal(typeof submitAsyncBatch, "function");

// These Node-only modules are loaded through variable import specifiers at
// runtime, so a successful top-level SDK import does not verify their files.
const sdkEntry = import.meta.resolve("@krischen99999/mini-agent-loop");
const credential = { type: "oauth", access: "smoke-token", refresh: "unused", expires: Date.now() + 60_000 };
for (const [file, exportName] of [
  ["anthropic", "anthropicOAuth"],
  ["openai-codex", "openaiCodexOAuth"],
  ["github-copilot", "githubCopilotOAuth"],
]) {
  const module = await import(new URL("./" + file + ".js", sdkEntry));
  assert.equal((await module[exportName].toAuth(credential)).apiKey, credential.access);
}
const bedrock = await import(new URL("./bedrock-converse-stream.js", sdkEntry));
assert.equal(typeof bedrock.stream, "function");
assert.equal(typeof bedrock.streamSimple, "function");
`, "utf8");
  execFileSync(process.execPath, [runtimeConsumer], { cwd: consumerDirectory, stdio: "inherit" });

  const declarationConsumer = path.join(consumerDirectory, "consumer.ts");
  await writeFile(declarationConsumer, `
import {
  PermissionManager,
  SubagentTaskRegistry,
  runAgentLoop,
  submitAsyncBatch,
  type AgentLoopOptions,
  type PermissionMode,
  type PermissionRequest,
  type PermissionTurnContext,
  type SubagentBatchTask,
  type SubagentTaskRecord,
  type SubagentWaitResult,
} from "@krischen99999/mini-agent-loop";

const mode: PermissionMode = new PermissionManager().getMode();
const options: Pick<AgentLoopOptions, "permissionMode" | "authorizeTool"> = {
  permissionMode: mode,
  authorizeTool: async (_tool, _args, _signal) => undefined,
};
type HostTurn = PermissionTurnContext;
type RequestRisk = PermissionRequest["risk"];
type Batch = SubagentBatchTask[];
type TaskRecord = SubagentTaskRecord;
type WaitMode = SubagentWaitResult["mode"];
type Registry = SubagentTaskRegistry;

void [options, runAgentLoop, submitAsyncBatch, null as HostTurn | null, null as RequestRisk | null,
  null as Batch | null, null as TaskRecord | null, null as WaitMode | null, null as Registry | null];
`, "utf8");
  execFileSync(process.execPath, [
    path.join(root, "node_modules/typescript/bin/tsc"),
    "--noEmit",
    "--strict",
    "--skipLibCheck",
    "--module", "NodeNext",
    "--moduleResolution", "NodeNext",
    "--target", "ES2022",
    "--types", "node",
    declarationConsumer,
  ], { cwd: consumerDirectory, stdio: "inherit" });

  console.log("Packed SDK runtime and declaration consumer smoke passed.");
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}
