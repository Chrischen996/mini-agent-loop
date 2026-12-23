import { cp, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { build } from "vite";
import { nodeResolve } from "@rollup/plugin-node-resolve";
import { builtinModules } from "node:module";
import ts from "typescript";

const nodeBuiltins = new Set(
  builtinModules.flatMap((name) => [name, `node:${name}`]),
);

async function buildEntry(
  input: string | Record<string, string>,
  entryFileName: string,
  emptyOutDir: boolean,
  externalizePackages = false,
): Promise<void> {
  await build({
    configFile: false,
    logLevel: "info",
    build: {
      ssr: true,
      target: "node22",
      outDir: "dist",
      emptyOutDir,
      chunkSizeLimit: 100000,
      rollupOptions: {
        input,
        output: {
          entryFileNames: entryFileName,
          chunkFileNames: "[name]-[hash].js",
          format: "esm",
          preserveModules: false,
        },
        external: (id) =>
          id === "react" ||
          id === "react-dom" ||
          id === "ink" ||
          nodeBuiltins.has(id) ||
          (externalizePackages && !id.startsWith(".") && !path.isAbsolute(id) && !path.extname(id)),
      },
      minify: process.env.NODE_ENV === "production",
    },
    plugins: [
      nodeResolve({ preferBuiltins: true }),
    ],
  });
}

function buildDeclarations(): void {
  const configPath = ts.findConfigFile(process.cwd(), ts.sys.fileExists, "tsconfig.json");
  if (!configPath) throw new Error("Unable to find tsconfig.json for SDK declaration build");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) {
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  }
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(configPath));
  const options: ts.CompilerOptions = {
    ...parsed.options,
    noEmit: false,
    declaration: true,
    emitDeclarationOnly: true,
    declarationDir: path.resolve("dist/types"),
    outDir: undefined,
    rootDir: path.resolve("src"),
    composite: false,
    incremental: false,
    rewriteRelativeImportExtensions: true,
  };
  const program = ts.createProgram([path.resolve("src/index.ts")], options);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length > 0) {
    const formatted = ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCurrentDirectory: ts.sys.getCurrentDirectory,
      getCanonicalFileName: (fileName) => fileName,
      getNewLine: () => ts.sys.newLine,
    });
    throw new Error(`SDK declaration build failed:\n${formatted}`);
  }
  const emitted = program.emit();
  if (emitted.emitSkipped || emitted.diagnostics.length > 0) {
    const formatted = ts.formatDiagnosticsWithColorAndContext(emitted.diagnostics, {
      getCurrentDirectory: ts.sys.getCurrentDirectory,
      getCanonicalFileName: (fileName) => fileName,
      getNewLine: () => ts.sys.newLine,
    });
    throw new Error(`SDK declaration emit failed:\n${formatted}`);
  }
}

async function rewriteDeclarationExtensions(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const filePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await rewriteDeclarationExtensions(filePath);
    } else if (entry.isFile() && entry.name.endsWith(".d.ts")) {
      const source = await readFile(filePath, "utf8");
      const rewritten = source.replace(/(["']\.\.?\/[^"']+)\.tsx?(?=["'])/g, "$1.js");
      if (rewritten !== source) await writeFile(filePath, rewritten, "utf8");
    }
  }
}

// Keep the existing CLI/TUI entries and add the Web server/launcher entries.
await buildEntry("src/cli.ts", "cli.js", true);
await buildEntry("src/tui/process-supervisor.ts", "tui-supervisor.js", false);
await buildEntry("src/tui/ink-main.tsx", "tui.js", false);
await buildEntry("src/tui/session/loop-worker.ts", "loop-worker.js", false);
await buildEntry("src/bg-tasks/runner.ts", "runner.js", false);
await buildEntry("src/server.ts", "server.js", false);
// Variable-specifier imports hide these Node-only modules from Rollup. Emit
// them beside the SDK and client bundles, where the runtime loaders look.
await buildEntry(
  {
    index: "src/index.ts",
    anthropic: "src/pi-ai/utils/oauth/anthropic.ts",
    "openai-codex": "src/pi-ai/utils/oauth/openai-codex.ts",
    "github-copilot": "src/pi-ai/utils/oauth/github-copilot.ts",
    "bedrock-converse-stream": "src/pi-ai/api/bedrock-converse-stream.ts",
  },
  "[name].js",
  false,
  true,
);
buildDeclarations();
await rewriteDeclarationExtensions(path.resolve("dist/types"));
await cp(
  path.resolve("skills/adapt-foreign-session"),
  path.resolve("dist/skills/adapt-foreign-session"),
  { recursive: true },
);
