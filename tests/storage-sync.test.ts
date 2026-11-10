import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/store.ts";
import { SyncService } from "../server/sync.ts";
import { loadConfig } from "../server/config.ts";
import { defaultDashboard } from "../shared/model.ts";
import type { Issue } from "../shared/model.ts";
const issue = (summary = "First"): Issue => ({
  id: "1",
  key: "TEST-1",
  summary,
  project: "TEST",
  type: "Задача",
  team: "Без команды",
  assignee: "Без исполнителя",
  labels: [],
  created: "2026-01-01T00:00:00Z",
  resolved: null,
  status: "Открыто",
  url: "https://jira.example.com",
});
test("dashboards, filters, widgets and order survive database reopening", () => {
  const dir = mkdtempSync(join(tmpdir(), "pdlc-"));
  try {
    const file = join(dir, "test.sqlite");
    let store = new Store(file);
    const input = defaultDashboard();
    input.name = "Мой дашборд";
    input.widgets.reverse();
    input.widgets[0].title = "Настроено";
    input.filters.team = "Данные";
    const saved = store.saveDashboard(input);
    store.close();
    store = new Store(file);
    assert.deepEqual(store.dashboard(saved.id), saved);
    assert.equal(store.dashboards().length, 2);
    store.close();
  } finally {
    rmSync(dir, { recursive: true });
  }
});
test("upsert by ID, pruning stale entries, source isolation", () => {
  const store = new Store(":memory:");
  store.success("source-a", [issue(), { ...issue(), id: "2" }]);
  store.success("source-b", [issue("Other source")]);
  store.success("source-a", [issue("Updated")]);
  assert.equal(store.issues("source-a").length, 1);
  assert.equal(store.issues("source-a")[0].summary, "Updated");
  assert.equal(store.issues("source-b")[0].summary, "Other source");
  store.close();
});
test("sync failure preserves last successful snapshot and timestamp; simultaneous sync coalesces", async () => {
  const store = new Store(":memory:");
  const config = loadConfig({});
  let calls = 0;
  const sync = new SyncService(store, config, async () => {
    calls++;
    if (calls > 1) throw new Error("HTTP 503");
    return [issue()];
  });
  const [first, second] = await Promise.all([sync.run(), sync.run()]);
  assert.equal(calls, 1);
  assert.deepEqual(first, second);
  assert.equal(first.error, null);
  const failed = await sync.run();
  assert.equal(failed.error, "HTTP 503");
  assert.equal(failed.lastSuccess, first.lastSuccess);
  assert.equal(failed.count, 1);
  assert.equal(failed.running, false);
  store.close();
});
