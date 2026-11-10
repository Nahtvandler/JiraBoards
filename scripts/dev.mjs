import { spawn } from "node:child_process";
// Forward preview/Vite CLI flags to Vite, while keeping the API on its own port.
const services = [
  spawn(
    process.execPath,
    [
      "--use-env-proxy",
      "--env-file-if-exists=.env",
      "--import",
      "tsx",
      "--watch",
      "server/index.ts",
    ],
    { stdio: "inherit", env: process.env },
  ),
  spawn(
    process.execPath,
    [
      "node_modules/vite/bin/vite.js",
      "--host",
      "0.0.0.0",
      ...process.argv.slice(2),
    ],
    { stdio: "inherit", env: process.env },
  ),
];
let stopping = false;
const stop = (code) => {
  if (stopping) return;
  stopping = true;
  for (const service of services) service.kill("SIGTERM");
  setTimeout(() => process.exit(code), 150).unref();
};
for (const service of services) {
  service.on("exit", (code) => stop(code ?? 0));
  service.on("error", () => stop(1));
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
