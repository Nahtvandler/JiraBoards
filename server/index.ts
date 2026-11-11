import express from "express";
import { resolve } from "node:path";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { Store } from "./store.ts";
import { attachDevReload } from "./dev-reload.ts";
import { SyncService } from "./sync.ts";
const config = loadConfig();
const store = new Store(config.DB_PATH, config.sourceDefaults);
const sync = new SyncService(store, config);
const app = createApp(store, config, sync);
const disposeReload =
  process.env.APP_DEV_RELOAD === "1"
    ? attachDevReload(app, resolve("dist-server/dev-reload.json"))
    : () => {};
app.use(express.static(resolve("dist")));
app.get("/{*path}", (_req, res) => res.sendFile(resolve("dist/index.html")));
const server = app.listen(config.PORT, config.HOST, () => {
  console.log(
    `Jira Boards API: http://${config.HOST}:${config.PORT} (${config.DATA_MODE})`,
  );
  sync.start();
});
const shutdown = () => {
  disposeReload();
  server.close(async () => {
    await sync.stop();
    store.close();
    process.exit(0);
  });
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
