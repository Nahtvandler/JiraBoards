import { test } from "node:test";
import assert from "node:assert/strict";
import { createMetadataLoader, metadataPollDelay } from "../src/metadata.ts";
import type { Options, SyncStatus } from "../shared/model.ts";
import { Store } from "../server/store.ts";
import { SyncService } from "../server/sync.ts";
import { loadConfig } from "../server/config.ts";
import { createApp } from "../server/app.ts";
import type { AddressInfo } from "node:net";

const status = (dashboardId: string, dataVersion: string): SyncStatus => ({
  dashboardId,
  queryHash: "test-query",
  progress: null,
  dataVersion,
  stale: false,
  running: false,
  lastSuccess: "2026-04-01T00:00:00Z",
  error: null,
  count: 1,
  mode: "jira",
  intervalMinutes: 15,
  timezone: "Europe/Moscow",
  categories: [],
  fieldsPending: false,
  jiraUrl: "https://jira.example.com",
});
const options: Options = {
  teams: ["A"],
  assignees: ["Anna"],
  issueTypes: ["Task"],
  components: [],
};
const config = () =>
  loadConfig({
    DATA_MODE: "jira",
    JIRA_URL: "https://jira.example.com",
    JIRA_EMAIL: "test@example.com",
    JIRA_TOKEN: "private-token",
    LOG_LEVEL: "silent",
    SYNC_INTERVAL_MINUTES: "0",
  });

test("repeated and concurrent status checks fetch filter options only once per data snapshot", async () => {
  let revision = "snapshot-1",
    statuses = 0,
    optionRequests = 0;
  const loader = createMetadataLoader({
    status: async (id) => {
      statuses++;
      return status(id, revision);
    },
    options: async () => {
      optionRequests++;
      return options;
    },
  });
  await Promise.all(Array.from({ length: 20 }, () => loader.load("A")));
  assert.equal(statuses, 1);
  assert.equal(optionRequests, 1);
  await loader.load("A");
  await loader.load("A");
  assert.equal(statuses, 3);
  assert.equal(optionRequests, 1);
  revision = "snapshot-2";
  await loader.load("A");
  assert.equal(optionRequests, 2);
  await loader.load("B");
  assert.equal(optionRequests, 3);
  assert.equal(metadataPollDelay(false), 30000);
  assert.equal(metadataPollDelay(true), 3000);
});

test("cancelled dashboard metadata cannot replace a fresh load or poison its cache", async () => {
  let resolveOld!: (s: SyncStatus) => void;
  let statusCalls = 0,
    optionCalls = 0;
  const old = new Promise<SyncStatus>((resolve) => {
    resolveOld = resolve;
  });
  const loader = createMetadataLoader({
    status: async (id) => (++statusCalls === 1 ? old : status(id, "fresh")),
    options: async () => {
      optionCalls++;
      return options;
    },
  });
  const pending = loader.load("A");
  await Promise.resolve();
  loader.abort("A");
  const fresh = await loader.load("A");
  assert.equal(fresh.status.dataVersion, "fresh");
  resolveOld(status("A", "old"));
  await assert.rejects(pending, { name: "AbortError" });
  await loader.load("A");
  assert.equal(optionCalls, 1);
});

test("one scheduled cycle downloads each distinct JQL once even with many dashboards", async () => {
  const c = config(),
    store = new Store(":memory:", c.sourceDefaults);
  const first = store.dashboards()[0];
  for (let i = 0; i < 8; i++)
    store.saveDashboard({
      ...first,
      name: `Copy ${i}`,
      source: {
        ...first.source,
        categories: [
          { id: "sdd", name: "SDD", field: "labels", values: [`SDD-${i}`] },
        ],
      },
    });
  for (let i = 0; i < 4; i++)
    store.saveDashboard({
      ...first,
      name: `Other ${i}`,
      source: { ...first.source, jql: "project = OTHER" },
    });
  const calls: string[] = [];
  let ready!: () => void;
  const done = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const sync = new SyncService(store, c, async (query) => {
    calls.push(query.JIRA_JQL);
    if (calls.length === 2) ready();
    return [];
  });
  try {
    sync.start();
    sync.start();
    await done;
    await new Promise<void>((resolve) => setImmediate(resolve));
    await sync.stop();
    assert.equal(calls.length, 2);
    assert.equal(new Set(calls).size, 2);
    for (const d of store.dashboards())
      assert.equal(
        store.cachedSource(d.id, c.connectionKey),
        sync.configuration(d.id).source,
      );
  } finally {
    await sync.stop();
    store.close();
  }
});

test("a failed query shared by many dashboards is not downloaded again within the same cycle", async () => {
  const c = config(),
    store = new Store(":memory:", c.sourceDefaults);
  const first = store.dashboards()[0];
  for (let i = 0; i < 10; i++)
    store.saveDashboard({ ...first, name: `Copy ${i}` });
  let calls = 0,
    ready!: () => void;
  const done = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const sync = new SyncService(store, c, async () => {
    calls++;
    ready();
    throw new Error("TLS failure");
  });
  try {
    sync.start();
    await done;
    await new Promise<void>((resolve) => setImmediate(resolve));
    await sync.stop();
    assert.equal(calls, 1);
    assert.ok(
      store
        .dashboards()
        .every((d) => sync.status(d.id).error === "TLS failure"),
    );
  } finally {
    await sync.stop();
    store.close();
  }
});

test("status/options GETs and label changes never trigger Jira downloads", async () => {
  const c = config(),
    store = new Store(":memory:", c.sourceDefaults);
  let calls = 0;
  const sync = new SyncService(store, c, async () => {
    calls++;
    return [];
  });
  const d = store.dashboards()[0];
  const server = createApp(store, c, sync).listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  try {
    for (let i = 0; i < 10; i++) {
      assert.equal(
        (await fetch(`${base}/status?dashboardId=${d.id}`)).status,
        200,
      );
      assert.equal(
        (await fetch(`${base}/options?dashboardId=${d.id}`)).status,
        200,
      );
    }
    assert.equal(calls, 0);
    await fetch(base + "/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dashboardId: d.id }),
    });
    assert.equal(calls, 1);
    const before = sync.status(d.id).dataVersion;
    const updated = await fetch(`${base}/dashboards/${d.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...d,
        source: {
          ...d.source,
          categories: [
            { id: "sdd", name: "SDD", field: "labels", values: ["NEW-SDD"] },
          ],
        },
      }),
    });
    assert.equal(updated.status, 200);
    assert.equal(calls, 1);
    assert.equal(sync.status(d.id).dataVersion, before);
    const changed = await fetch(`${base}/dashboards/${d.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...d,
        source: { ...d.source, jql: "project = OTHER" },
      }),
    });
    assert.equal(changed.status, 200);
    assert.equal(calls, 2);
  } finally {
    await sync.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});
