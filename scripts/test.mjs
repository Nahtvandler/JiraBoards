import { build } from "esbuild";
import { spawn } from "node:child_process";
import { root } from "./build-config.mjs";

// Compile the TypeScript tests with the same esbuild version as the app.
// Dependencies remain external and resolve from the repository's node_modules.
await build({
  absWorkingDir: root,
  entryPoints: ["tests/run.ts"],
  outfile: "dist-tests/run.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
  target: ["node24"],
  sourcemap: "inline",
  logLevel: "warning",
});
const child = spawn(
  process.execPath,
  ["--enable-source-maps", "dist-tests/run.mjs"],
  { cwd: root, stdio: "inherit", env: process.env },
);
child.once("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.once("exit", (code) => {
  process.exitCode = code ?? 1;
});
process.on("SIGINT", () => child.kill("SIGINT"));
process.on("SIGTERM", () => child.kill("SIGTERM"));
