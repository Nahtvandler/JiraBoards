import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { Store } from "../server/store.ts";
import { SyncService } from "../server/sync.ts";
import { createApp } from "../server/app.ts";
import { loadConfig } from "../server/config.ts";
import { defaultDashboard, type Issue } from "../shared/model.ts";

const issue: Issue = {
  id: "1",
  key: "TEST-1",
  summary: "Кеш",
  project: "TEST",
  type: "Задача",
  team: "Платформа",
  assignee: "Анна",
  labels: [],
  created: "2026-01-01T00:00:00Z",
  resolved: null,
  status: "Открыто",
  url: "https://jira.example.com/browse/TEST-1",
};

test("trash migrates the old database, preserves the snapshot and survives an empty workspace restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "pdlc-trash-"));
  const path = join(directory, "db.sqlite");
  let store: Store | undefined;
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(
      "CREATE TABLE dashboards (id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at TEXT NOT NULL)",
    );
    legacy
      .prepare("INSERT INTO dashboards VALUES (?,?,?)")
      .run(
        "legacy",
        JSON.stringify(defaultDashboard()),
        "2026-01-01T00:00:00Z",
      );
    legacy.close();
    const config = loadConfig({});
    store = new Store(path, config.sourceDefaults);
    const original = store.dashboard("legacy")!;
    store.success(config.source, [issue]);
    store.bindSource(original.id, config.connectionKey, config.source);
    assert.equal(store.deleteDashboard("missing"), false);
    assert.equal(store.deleteDashboard(original.id), true);
    assert.equal(store.deleteDashboard(original.id), false);
    assert.equal(store.dashboard(original.id), undefined);
    assert.deepEqual(store.dashboards(), []);
    assert.ok(store.deletedDashboards()[0].deletedAt);
    store.close();
    store = new Store(path, config.sourceDefaults);
    assert.deepEqual(
      store.dashboards(),
      [],
      "do not recreate the seed dashboard after deleting the last one",
    );
    assert.equal(store.deletedDashboards().length, 1);
    assert.deepEqual(store.restoreDashboard(original.id), original);
    assert.deepEqual(store.deletedDashboards(), []);
    const sync = new SyncService(store, config);
    assert.deepEqual(sync.issues(original.id), [issue]);
    assert.equal(sync.status(original.id).count, 1);
    assert.ok(sync.status(original.id).lastSuccess);
  } finally {
    store?.close();
    rmSync(directory, { recursive: true });
  }
});

test("deleting a dashboard keeps shared Jira downloads alive; deleting the last user cancels without replacing the cache", async () => {
  const config = loadConfig({});
  const store = new Store(":memory:", config.sourceDefaults);
  const first = store.dashboards()[0];
  const second = store.saveDashboard({ ...first, name: "Общий источник" });
  store.success(config.source, [issue]);
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let signal: AbortSignal | undefined;
  const sync = new SyncService(
    store,
    config,
    async (_config, currentSignal) => {
      signal = currentSignal;
      markStarted();
      await new Promise<void>((resolve) =>
        currentSignal!.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
      return [{ ...issue, summary: "Частичный новый срез" }];
    },
  );
  try {
    const pending = sync.run(first.id);
    await started;
    store.deleteDashboard(first.id);
    sync.cancelUnused();
    assert.equal(signal!.aborted, false);
    const shared = sync.run(second.id);
    store.deleteDashboard(second.id);
    sync.cancelUnused();
    assert.equal(signal!.aborted, true);
    await Promise.all([pending, shared]);
    assert.deepEqual(store.issues(config.source), [issue]);
    assert.equal(store.state(config.source).error, null);
    await sync.stop();
    store.restoreDashboard(first.id);
    assert.equal(sync.status(first.id).count, 1);
    assert.equal(sync.status(first.id).running, false);
  } finally {
    await sync.stop();
    store.close();
  }
});

test("HTTP delete/restore excludes deleted dashboards from status, reports and updates and permits creating from empty", async () => {
  const config = loadConfig({});
  const store = new Store(":memory:", config.sourceDefaults);
  const original = store.dashboards()[0];
  store.success(config.source, [issue]);
  let downloads = 0;
  const sync = new SyncService(store, config, async () => {
    downloads++;
    return [issue];
  });
  const server = createApp(store, config, sync).listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const request = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(base + path, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
    });
    return { status: response.status, data: await response.json() };
  };
  try {
    assert.equal(
      (await request(`/dashboards/${original.id}`, "DELETE")).status,
      415,
    );
    const removed = await request(`/dashboards/${original.id}`, "DELETE", {});
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.data.dashboards, []);
    assert.deepEqual((await request("/dashboards")).data, []);
    assert.equal(
      (await request("/dashboards/deleted")).data[0].id,
      original.id,
    );
    assert.equal(
      (await request(`/status?dashboardId=${original.id}`)).status,
      404,
    );
    assert.equal(
      (await request(`/options?dashboardId=${original.id}`)).status,
      404,
    );
    assert.equal(
      (
        await request("/report", "POST", {
          dashboardId: original.id,
          filters: original.filters,
          widgets: original.widgets,
        })
      ).status,
      404,
    );
    assert.equal(
      (await request(`/dashboards/${original.id}`, "PUT", original)).status,
      404,
    );
    assert.equal(
      (await request(`/dashboards/${original.id}`, "DELETE", {})).status,
      404,
    );
    assert.equal(
      (await request("/dashboards/missing/restore", "POST", {})).status,
      404,
    );
    const created = await request("/dashboards", "POST", {
      ...defaultDashboard(),
      name: "После удаления",
      widgets: [],
    });
    assert.equal(created.status, 201);
    assert.ok(created.data.source);
    const restored = await request(
      `/dashboards/${original.id}/restore`,
      "POST",
      {},
    );
    assert.equal(restored.status, 200);
    assert.deepEqual(restored.data, original);
    assert.equal((await request("/dashboards/deleted")).data.length, 0);
    assert.equal((await request("/dashboards")).data.length, 2);
    assert.equal(
      downloads,
      0,
      "restoring a valid cached source does not refetch Jira",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sync.stop();
    store.close();
  }
});
