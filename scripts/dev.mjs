import "dotenv/config";
import { context } from "esbuild";
import { spawn } from "node:child_process";
import { watchFile, unwatchFile } from "node:fs";
import { parseArgs } from "node:util";
import {
  browserOptions,
  cleanOutputs,
  htmlTemplate,
  root,
  serverOptions,
  signalBrowserBuild,
  writeHtml,
} from "./build-config.mjs";

const { values } = parseArgs({
  options: {
    host: { type: "string" },
    port: { type: "string" },
    strictPort: { type: "boolean" },
  },
});
const env = {
  ...process.env,
  ...(values.host ? { HOST: values.host } : {}),
  ...(values.port ? { PORT: values.port } : {}),
};
const contexts = [];
let server;
let stopping = false;
let serving = false;
let restartQueue = Promise.resolve();

async function stopServer() {
  const child = server;
  server = undefined;
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null)
    return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 3000);
  await exited;
  clearTimeout(timeout);
}

function startServer() {
  if (stopping) return;
  const child = spawn(
    process.execPath,
    ["--use-env-proxy", "--env-file-if-exists=.env", "dist-server/index.js"],
    { cwd: root, stdio: "inherit", env },
  );
  server = child;
  child.once("error", (error) => {
    console.error(error.message);
    void stop(1);
  });
  child.once("exit", (code) => {
    if (server === child && !stopping) {
      server = undefined;
      void stop(code ?? 1);
    }
  });
}

async function stop(code) {
  if (stopping) return;
  stopping = true;
  unwatchFile(htmlTemplate);
  await restartQueue;
  await stopServer();
  await Promise.all(contexts.map((ctx) => ctx.dispose()));
  process.exit(code);
}
process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));

try {
  await cleanOutputs();
  const web = await context({
    ...browserOptions(false),
    plugins: [
      {
        name: "browser-reload",
        setup(build) {
          build.onEnd(async (result) => {
            if (!result.errors.length) await signalBrowserBuild();
          });
        },
      },
    ],
  });
  contexts.push(web);
  const api = await context({
    ...serverOptions,
    plugins: [
      {
        name: "server-restart",
        setup(build) {
          build.onEnd(async (result) => {
            if (!serving || stopping || result.errors.length) return;
            restartQueue = restartQueue.then(async () => {
              await stopServer();
              startServer();
            });
            await restartQueue;
          });
        },
      },
    ],
  });
  contexts.push(api);
  await Promise.all(contexts.map((ctx) => ctx.rebuild()));
  await writeHtml(true);
  await Promise.all(contexts.map((ctx) => ctx.watch()));
  watchFile(htmlTemplate, { interval: 500 }, () => {
    void writeHtml(true).catch((error) =>
      console.error("HTML rebuild failed:", error.message),
    );
  });
  serving = true;
  startServer();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  await stop(1);
}
