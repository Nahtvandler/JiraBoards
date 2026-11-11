import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import { Store } from "../server/store.ts";
import { loadConfig, type Config } from "../server/config.ts";
import { SyncService } from "../server/sync.ts";
import { createApp } from "../server/app.ts";
import { fetchJira } from "../server/jira.ts";
import { defaultFilters, type Dashboard, type Issue } from "../shared/model.ts";

const configuration = (env: NodeJS.ProcessEnv = {}) =>
  loadConfig({
    DATA_MODE: "jira",
    JIRA_URL: "https://jira.example.com",
    JIRA_EMAIL: "server@example.com",
    JIRA_TOKEN: "server-only-token",
    JIRA_JQL: "project = A",
    SYNC_INTERVAL_MINUTES: "0",
    ...env,
  });
const issue = (project: string, labels = ["FD_SDD"]): Issue => ({
  id: "1",
  key: `${project}-1`,
  summary: project,
  project,
  labels,
  team: project,
  assignee: "Anna",
  type: "Task",
  created: "2026-04-01T10:00:00Z",
  resolved: "2026-04-10T10:00:00Z",
  status: "Done",
  url: `https://jira.example.com/browse/${project}-1`,
});
const changeQuery = (store: Store, d: Dashboard, jql: string) =>
  store.saveDashboard({ ...d, source: { ...d.source, jql } }, d.id);
const period = {
  ...defaultFilters,
  preset: "custom" as const,
  from: "2026-04-01",
  to: "2026-04-30",
};

test("legacy JQL and labels migrate once; saved settings survive restart and changed env", () => {
  const dir = mkdtempSync(join(tmpdir(), "pdlc-settings-"));
  const file = join(dir, "db.sqlite");
  const env = configuration({
    AI_LABELS: "legacy-ai",
    AI_SDD_LABELS: "legacy-sdd",
    AI_HGSDLC_LABELS: "legacy-hg",
  });
  let store = new Store(file, env.sourceDefaults);
  try {
    const d = store.dashboards()[0];
    const old = JSON.parse(JSON.stringify(d));
    delete old.source;
    store.db
      .prepare("UPDATE dashboards SET payload=? WHERE id=?")
      .run(JSON.stringify(old), d.id);
    store.success(env.source, [issue("A", ["legacy-sdd"])]);
    store.close();
    store = new Store(file, env.sourceDefaults);
    assert.deepEqual(store.dashboard(d.id)!.source, env.sourceDefaults);
    assert.equal(new SyncService(store, env).issues(d.id)[0].key, "A-1");
    const saved = changeQuery(store, store.dashboard(d.id)!, "project = SAVED");
    saved.source.categories.find((c) => c.id === "legacy-ai")!.values = [
      "saved-label",
    ];
    store.saveDashboard(saved, d.id);
    store.close();
    store = new Store(
      file,
      configuration({
        JIRA_JQL: "project = ENV_CHANGED",
        AI_LABELS: "env-changed",
      }).sourceDefaults,
    );
    assert.equal(store.dashboard(d.id)!.source.jql, "project = SAVED");
    assert.deepEqual(
      store
        .dashboard(d.id)!
        .source.categories.find((c) => c.id === "legacy-ai")!.values,
      ["saved-label"],
    );
    const { source: _source, ...oldClientInput } = store.dashboard(d.id)!;
    store.saveDashboard({ ...oldClientInput, name: "Renamed" }, d.id);
    assert.equal(store.dashboard(d.id)!.source.jql, "project = SAVED");
  } finally {
    store.close();
    rmSync(dir, { recursive: true });
  }
});

test("different dashboard queries isolate records, status and failures even for identical issue IDs", async () => {
  const config = configuration(),
    store = new Store(":memory:", config.sourceDefaults);
  try {
    const a = store.dashboards()[0],
      b = store.saveDashboard({
        ...a,
        name: "B",
        source: { ...a.source, jql: "project = B" },
      });
    const sync = new SyncService(store, config, async (c) => [
      issue(c.JIRA_JQL.endsWith("B") ? "B" : "A"),
    ]);
    await Promise.all([sync.run(a.id), sync.run(b.id)]);
    assert.equal(sync.issues(a.id)[0].key, "A-1");
    assert.equal(sync.issues(b.id)[0].key, "B-1");
    assert.equal(sync.status(a.id).dashboardId, a.id);
    assert.equal(sync.status(b.id).dashboardId, b.id);
    assert.notEqual(
      sync.configuration(a.id).source,
      sync.configuration(b.id).source,
    );
  } finally {
    store.close();
  }
});

test("same JQL shares one download while each dashboard retains its own label classification", async () => {
  const config = configuration(),
    store = new Store(":memory:", config.sourceDefaults);
  try {
    const a = store.dashboards()[0],
      b = store.saveDashboard({
        ...a,
        name: "Other labels",
        source: {
          ...a.source,
          categories: [
            {
              id: "sdd",
              name: "SDD",
              field: "labels",
              values: ["different-sdd"],
            },
          ],
        },
      });
    let calls = 0;
    const sync = new SyncService(store, config, async () => {
      calls++;
      return [issue("A")];
    });
    await Promise.all([sync.run(a.id), sync.run(b.id)]);
    assert.equal(calls, 1);
    assert.equal(
      sync.configuration(a.id).source,
      sync.configuration(b.id).source,
    );
    assert.ok(
      sync
        .status(a.id)
        .categories.find((c) => c.id === "sdd")!
        .values.includes("FD_SDD"),
    );
    assert.deepEqual(
      sync.status(b.id).categories.find((c) => c.id === "sdd")!.values,
      ["different-sdd"],
    );
  } finally {
    store.close();
  }
});

test("failed new JQL preserves only this dashboard previous successful query until recovery", async () => {
  const config = configuration(),
    store = new Store(":memory:", config.sourceDefaults);
  try {
    let fail = false;
    const sync = new SyncService(store, config, async (c) => {
      if (fail) throw new Error("Invalid JQL");
      return [issue(c.JIRA_JQL)];
    });
    const d = store.dashboards()[0];
    const first = await sync.run(d.id);
    changeQuery(store, d, "project = NEW");
    fail = true;
    const failed = await sync.run(d.id);
    assert.equal(failed.stale, true);
    assert.equal(failed.error, "Invalid JQL");
    assert.equal(failed.lastSuccess, first.lastSuccess);
    assert.equal(sync.issues(d.id)[0].summary, "project = A");
    fail = false;
    const recovered = await sync.run(d.id);
    assert.equal(recovered.stale, false);
    assert.equal(recovered.error, null);
    assert.equal(sync.issues(d.id)[0].summary, "project = NEW");
  } finally {
    store.close();
  }
});

test("an obsolete slow sync cannot overwrite the current dashboard snapshot pointer", async () => {
  const config = configuration(),
    store = new Store(":memory:", config.sourceDefaults);
  let release!: (issues: Issue[]) => void;
  const slow = new Promise<Issue[]>((resolve) => {
    release = resolve;
  });
  const sync = new SyncService(store, config, async (c) => {
    if (c.JIRA_JQL === "slow") return slow;
    if (c.JIRA_JQL === "broken") throw new Error("Invalid JQL");
    return [issue(c.JIRA_JQL)];
  });
  try {
    let d = store.dashboards()[0];
    await sync.run(d.id);
    d = changeQuery(store, d, "slow");
    const oldRequest = sync.run(d.id);
    d = changeQuery(store, d, "fast");
    await sync.run(d.id);
    release([issue("slow")]);
    await oldRequest;
    d = changeQuery(store, d, "broken");
    await sync.run(d.id);
    assert.equal(sync.status(d.id).stale, true);
    assert.equal(sync.issues(d.id)[0].summary, "fast");
  } finally {
    release([]);
    await sync.stop();
    store.close();
  }
});

test("changing Jira connection never falls back to data from the old connection", async () => {
  const config = configuration(),
    store = new Store(":memory:", config.sourceDefaults);
  try {
    const id = store.dashboards()[0].id;
    const old = new SyncService(store, config, async () => [issue("OLD")]);
    await old.run(id);
    const fresh = new SyncService(
      store,
      configuration({ JIRA_URL: "https://other-jira.example.com" }),
      async () => {
        throw new Error("Unavailable");
      },
    );
    await fresh.run(id);
    assert.equal(fresh.issues(id).length, 0);
    assert.equal(fresh.status(id).lastSuccess, null);
  } finally {
    store.close();
  }
});

test("startup synchronizes all saved queries instead of only the first dashboard", async () => {
  const config = configuration(),
    store = new Store(":memory:", config.sourceDefaults);
  const first = store.dashboards()[0];
  store.saveDashboard({
    ...first,
    name: "B",
    source: { ...first.source, jql: "project = B" },
  });
  let done!: () => void;
  const ready = new Promise<void>((resolve) => {
    done = resolve;
  });
  const calls: string[] = [];
  const sync = new SyncService(store, config, async (c) => {
    calls.push(c.JIRA_JQL);
    if (calls.length === 2) done();
    return [issue(c.JIRA_JQL)];
  });
  try {
    sync.start();
    await ready;
    await sync.stop();
    assert.deepEqual(new Set(calls), new Set(["project = A", "project = B"]));
  } finally {
    await sync.stop();
    store.close();
  }
});

test("HTTP settings select dashboard reports/options/drill, persist, sync Jira JQL and keep credentials server-only", async () => {
  const config = configuration(),
    store = new Store(":memory:", config.sourceDefaults);
  const sent: { url: string; jql: string; authorization: string | null }[] = [];
  const sync = new SyncService(store, config, async (c) =>
    fetchJira(c, (async (url, init) => {
      const jql = JSON.parse(init!.body as string).jql;
      if (jql === "INVALID") return new Response("", { status: 400 });
      sent.push({
        url: String(url),
        jql,
        authorization: new Headers(init?.headers).get("Authorization"),
      });
      const project = jql.includes("B") ? "B" : "A";
      return Response.json({
        isLast: true,
        issues: [
          {
            id: "1",
            key: `${project}-1`,
            fields: {
              summary: project,
              project: { key: project },
              issuetype: { name: "Task" },
              labels: [project === "A" ? "FD_SDD" : "FD_HGSDLC"],
              created: "2026-04-01T10:00:00Z",
              resolutiondate: "2026-04-10T10:00:00Z",
              status: { name: "Done" },
            },
          },
        ],
      });
    }) as typeof fetch),
  );
  const server = createApp(store, config, sync).listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  async function request(path: string, body?: unknown, method = "POST") {
    const response = await fetch(base + path, {
      method: body === undefined ? "GET" : method,
      ...(body === undefined
        ? {}
        : {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
    });
    return { status: response.status, data: await response.json() };
  }
  try {
    const a = store.dashboards()[0];
    await sync.run(a.id);
    const created = await request("/dashboards", {
      ...a,
      name: "B",
      source: { ...a.source, jql: "project = B" },
    });
    const b = created.data;
    await sync.run(b.id);
    assert.equal(created.status, 201);
    assert.equal(b.source.jql, "project = B");
    for (const [id, sdd] of [
      [a.id, 1],
      [b.id, 0],
    ] as const) {
      const report = await request("/report", {
        dashboardId: id,
        filters: period,
        widgets: a.widgets,
      });
      assert.equal(report.data.widgets[0].breakdown.sdd.matched, sdd);
      assert.equal(
        (await request(`/status?dashboardId=${id}`)).data.dashboardId,
        id,
      );
      const options = await request(`/options?dashboardId=${id}`);
      assert.ok(options.data.teams);
      const drill = await request("/issues", {
        dashboardId: id,
        filters: period,
        widget: a.widgets[0],
        drill: {},
      });
      assert.equal(drill.data.issues[0].key, id === a.id ? "A-1" : "B-1");
    }
    const relabel = await request(
      `/dashboards/${b.id}`,
      {
        ...b,
        source: {
          ...b.source,
          categories: [
            { id: "sdd", name: "SDD", field: "labels", values: ["FD_HGSDLC"] },
          ],
        },
      },
      "PUT",
    );
    assert.equal(relabel.status, 200);
    await sync.run(b.id);
    const report = await request("/report", {
      dashboardId: b.id,
      filters: period,
      widgets: a.widgets,
    });
    assert.equal(report.data.widgets[0].breakdown.sdd.matched, 1);
    const invalid = await request(
      `/dashboards/${b.id}`,
      { ...b, source: { ...b.source, jql: "" } },
      "PUT",
    );
    assert.equal(invalid.status, 400);
    const noLabels = await request(
      `/dashboards/${b.id}`,
      {
        ...b,
        source: {
          ...b.source,
          categories: [
            { id: "empty", name: "Empty", field: "labels", values: [] },
          ],
        },
      },
      "PUT",
    );
    assert.equal(noLabels.status, 400);
    assert.equal(
      store.dashboard(b.id)!.source.categories.find((c) => c.id === "sdd")!
        .values[0],
      "FD_HGSDLC",
    );
    const injected = await request(
      `/dashboards/${b.id}`,
      {
        ...b,
        source: {
          ...b.source,
          JIRA_URL: "https://evil.example.com",
          JIRA_TOKEN: "other-token",
        },
      },
      "PUT",
    );
    assert.equal(injected.status, 400);
    // Preserve a pre-migration cached snapshot even without a pointer row.
    store.db
      .prepare("DELETE FROM dashboard_cache WHERE dashboard_id=?")
      .run(b.id);
    const current = store.dashboard(b.id)!;
    await request(
      `/dashboards/${b.id}`,
      { ...current, source: { ...current.source, jql: "INVALID" } },
      "PUT",
    );
    await sync.run(b.id);
    assert.equal(sync.status(b.id).stale, true);
    assert.equal(sync.issues(b.id)[0].key, "B-1");
    const publicData =
      JSON.stringify((await request("/dashboards")).data) +
      JSON.stringify((await request(`/status?dashboardId=${b.id}`)).data);
    assert.ok(!publicData.includes(config.JIRA_TOKEN));
    assert.ok(!publicData.includes(config.JIRA_EMAIL));
    assert.ok(sent.some((r) => r.jql === "project = B"));
    assert.ok(
      sent.every(
        (r) =>
          r.url === `${config.JIRA_URL}/rest/api/3/search/jql` &&
          r.authorization ===
            `Basic ${Buffer.from(`${config.JIRA_EMAIL}:${config.JIRA_TOKEN}`).toString("base64")}`,
      ),
    );
    assert.equal((await request("/status?dashboardId=missing")).status, 404);
    assert.equal(
      (
        await request("/report", {
          dashboardId: "missing",
          filters: period,
          widgets: a.widgets,
        })
      ).status,
      404,
    );
  } finally {
    await sync.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});
