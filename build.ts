import { cp } from "node:fs/promises";
import path from "node:path";
import { build } from "vite";
import { nodeResolve } from "@rollup/plugin-node-resolve";
import { builtinModules } from "node:module";

const nodeBuiltins = new Set(
  builtinModules.flatMap((name) => [name, `node:${name}`]),
);

async function buildEntry(
  input: string,
  entryFileName: string,
  emptyOutDir: boolean,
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
          nodeBuiltins.has(id),
      },
      minify: process.env.NODE_ENV === "production",
    },
    plugins: [
      nodeResolve({ preferBuiltins: true }),
    ],
  });
}

// Keep the existing CLI/TUI entries and add the Web server/launcher entries.
await buildEntry("src/cli.ts", "cli.js", true);
await buildEntry("src/tui/process-supervisor.ts", "tui-supervisor.js", false);
await buildEntry("src/tui/ink-main.tsx", "tui.js", false);
await buildEntry("src/tui/session/loop-worker.ts", "loop-worker.js", false);
await buildEntry("src/bg-tasks/runner.ts", "runner.js", false);
await buildEntry("src/server.ts", "server.js", false);
await cp(
  path.resolve("skills/adapt-foreign-session"),
  path.resolve("dist/skills/adapt-foreign-session"),
  { recursive: true },
);
