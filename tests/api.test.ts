import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApp } from "../server/app.ts";
import { loadConfig } from "../server/config.ts";
import { Store } from "../server/store.ts";
import { SyncService } from "../server/sync.ts";
import { defaultDashboard, type Issue } from "../shared/model.ts";

test("HTTP API: reports, drill-down, filters, dashboard CRUD and validation", async () => {
  const config = loadConfig({});
  const store = new Store(":memory:", config.sourceDefaults);
  const issues: Issue[] = Array.from({ length: 40 }, (_, i) => ({
    id: String(i),
    key: `TEST-${i}`,
    summary: `Задача ${i}`,
    project: "TEST",
    type: "Задача",
    team: i < 20 ? "Платформа" : "Продукт",
    assignee: "Анна",
    labels: i < 14 ? ["FD_SDD"] : [],
    created: "2025-01-01T12:00:00Z",
    resolved: "2026-04-15T12:00:00Z",
    status: "Закрыто",
    url: `https://jira.example.com/browse/TEST-${i}`,
  }));
  store.success(config.source, issues);
  const sync = new SyncService(store, config, async () => issues);
  const app = createApp(store, config, sync);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const request = async (path: string, body?: unknown, method = "POST") => {
    const res = await fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : method,
      ...(body === undefined
        ? {}
        : {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
    });
    return { status: res.status, data: await res.json() };
  };
  try {
    const input = defaultDashboard();
    input.filters = {
      ...input.filters,
      preset: "custom",
      from: "2026-04-01",
      to: "2026-04-30",
    };
    const report = await request("/report", input);
    assert.equal(report.status, 200);
    assert.equal(report.data.widgets[0].counts.coverage, 35);
    for (const [matchedOnly, total] of [
      [true, 14],
      [false, 40],
    ] as const) {
      const drill = await request("/issues", {
        filters: input.filters,
        widget: input.widgets[0],
        drill: { matchedOnly },
      });
      assert.equal(drill.data.total, total);
      assert.equal(drill.data.selectionTotal, total);
    }
    const created = await request("/issues", {
      filters: input.filters,
      widget: input.widgets[2],
      drill: { kind: "created" },
    });
    assert.equal(created.data.total, 0);
    const narrowed = await request("/report", {
      ...input,
      filters: { ...input.filters, team: "Продукт" },
    });
    assert.equal(narrowed.data.widgets[0].counts.total, 20);
    assert.equal(narrowed.data.widgets[0].counts.matched, 0);
    const secondPage = await request("/issues", {
      filters: input.filters,
      widget: input.widgets[0],
      drill: {},
      page: 2,
    });
    assert.equal(secondPage.data.issues.length, 15);
    const searched = await request("/issues", {
      filters: input.filters,
      widget: input.widgets[0],
      drill: {},
      search: "TEST-39",
    });
    assert.equal(searched.data.total, 1);
    assert.equal(searched.data.selectionTotal, 40);
    const dashboard = await request("/dashboards", { ...input, name: "Новый" });
    assert.equal(dashboard.status, 201);
    const updated = {
      ...dashboard.data,
      name: "Переименован",
      widgets: [...dashboard.data.widgets].reverse(),
    };
    assert.equal(
      (await request(`/dashboards/${dashboard.data.id}`, updated, "PUT"))
        .status,
      200,
    );
    const all = (await request("/dashboards")).data;
    assert.deepEqual(
      all
        .find((d: { id: string }) => d.id === dashboard.data.id)
        .widgets.map((w: { id: string }) => w.id),
      updated.widgets.map((w: { id: string }) => w.id),
    );
    const duplicate = await request("/dashboards", {
      ...updated,
      name: "Копия",
    });
    assert.notEqual(duplicate.data.id, updated.id);
    assert.equal(
      (
        await request("/report", {
          ...input,
          filters: { ...input.filters, from: "2026-05-01" },
        })
      ).status,
      400,
    );
    assert.equal(
      (await request("/report", { filters: {}, widgets: [null] })).status,
      400,
    );
    assert.equal(
      (await request("/dashboards/missing", input, "PUT")).status,
      404,
    );
    const status = (await request("/status")).data;
    assert.equal(status.count, 40);
    assert.ok(!JSON.stringify(status).includes("JIRA_TOKEN"));
    const csrf = await fetch(`${base}/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "cross-site",
      },
      body: "{}",
    });
    assert.equal(csrf.status, 403);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});
