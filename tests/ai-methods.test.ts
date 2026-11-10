import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../server/config.ts";
import { count, drillIssues, reportWidget } from "../server/analytics.ts";
import { demoIssues } from "../server/demo.ts";
import { Store } from "../server/store.ts";
import { SyncService } from "../server/sync.ts";
import { createApp } from "../server/app.ts";
import {
  defaultDashboard,
  defaultFilters,
  newWidget,
  type AiKind,
  type Issue,
} from "../shared/model.ts";
import { isAi } from "../shared/ai.ts";
import type { AddressInfo } from "node:net";

const config = loadConfig({ AI_LABELS: "FD_SDD,FD_HGSDLC" });
const zone = "Europe/Moscow";
const filters = {
  ...defaultFilters,
  preset: "custom" as const,
  from: "2026-04-01",
  to: "2026-04-30",
};
const issue = (
  id: string,
  labels: string[],
  changes: Partial<Issue> = {},
): Issue => ({
  id,
  key: `APP-${id}`,
  summary: "AI method test",
  project: "APP",
  type: "Task",
  team: "Platform",
  assignee: "Anna",
  created: "2026-04-05T12:00:00Z",
  resolved: "2026-04-20T12:00:00Z",
  status: "Done",
  url: `https://jira.example.com/browse/APP-${id}`,
  labels,
  ...changes,
});
const issues = [
  issue("1", ["FD_SDD"]),
  issue("2", ["FD_HGSDLC"]),
  issue("3", ["FD_SDD", "FD_HGSDLC"], { created: "2025-01-01T12:00:00Z" }),
  issue("4", []),
  issue("5", ["FD_SDD"], { resolved: null }),
];
const closed = issues.filter((i) => i.resolved);

test("AI union counts a task with two labels once; SDD and HGSDLC overlap", () => {
  assert.deepEqual(count(closed, config.aiLabels), {
    ai: 3,
    total: 4,
    coverage: 75,
  });
  assert.deepEqual(count(closed, config.aiLabels, "sdd"), {
    ai: 2,
    total: 4,
    coverage: 50,
  });
  assert.deepEqual(count(closed, config.aiLabels, "hgsdlc"), {
    ai: 2,
    total: 4,
    coverage: 50,
  });
  assert.equal(isAi(issue("lower", ["fd_sdd"]), config.aiLabels), false);
});

test("all three methods work in KPI, trend and table with matching drill-downs", () => {
  for (const type of ["kpi", "coverage", "table"] as const)
    for (const aiKind of ["ai", "sdd", "hgsdlc"] as const) {
      const widget = { ...newWidget(type, type), aiKind };
      const report = reportWidget(
        issues,
        filters,
        widget,
        zone,
        config.aiLabels,
      );
      assert.equal(report.counts.ai, aiKind === "ai" ? 3 : 2);
      assert.equal(report.counts.total, 4);
      assert.equal(report.breakdown.ai.ai, 3);
      assert.equal(report.breakdown.sdd.ai, 2);
      assert.equal(report.breakdown.hgsdlc.ai, 2);
      assert.equal(
        drillIssues(
          issues,
          filters,
          widget,
          { kind: "closed", aiOnly: true },
          zone,
          config.aiLabels,
        ).length,
        report.counts.ai,
      );
      assert.equal(
        drillIssues(
          issues,
          filters,
          widget,
          { kind: "closed", aiOnly: false },
          zone,
          config.aiLabels,
        ).length,
        4,
      );
      for (const group of report.groups)
        assert.equal(
          drillIssues(
            issues,
            filters,
            widget,
            { kind: "closed", aiOnly: true, group: group.name },
            zone,
            config.aiLabels,
          ).length,
          group.ai,
        );
      for (const bucket of report.buckets)
        assert.equal(
          drillIssues(
            issues,
            filters,
            widget,
            { kind: "closed", aiOnly: true, bucket: bucket.key },
            zone,
            config.aiLabels,
          ).length,
          bucket.ai,
        );
    }
});

test("flow methods independently count creation and resolution, including old tasks", () => {
  for (const interval of ["week", "month"] as const)
    for (const scope of ["all", "ai", "sdd", "hgsdlc"] as const) {
      const widget = { ...newWidget("flow", "flow"), scope, interval };
      const report = reportWidget(
        issues,
        filters,
        widget,
        zone,
        config.aiLabels,
      );
      const drill = { aiOnly: scope !== "all" };
      const created = drillIssues(
        issues,
        filters,
        widget,
        { ...drill, kind: "created" },
        zone,
        config.aiLabels,
      );
      const resolved = drillIssues(
        issues,
        filters,
        widget,
        { ...drill, kind: "closed" },
        zone,
        config.aiLabels,
      );
      assert.equal(
        report.buckets.reduce((sum, b) => sum + b.created, 0),
        created.length,
      );
      assert.equal(
        report.buckets.reduce((sum, b) => sum + b.closed, 0),
        resolved.length,
      );
      if (scope === "sdd") {
        assert.deepEqual(
          new Set(created.map((i) => i.id)),
          new Set(["1", "5"]),
        );
        assert.deepEqual(
          new Set(resolved.map((i) => i.id)),
          new Set(["1", "3"]),
        );
      }
      for (const bucket of report.buckets)
        for (const kind of ["created", "closed"] as const)
          assert.equal(
            drillIssues(
              issues,
              filters,
              widget,
              { ...drill, kind, bucket: bucket.key },
              zone,
              config.aiLabels,
            ).length,
            bucket[kind],
          );
    }
});

test("breakdown selection overrides widget method while preserving global/widget filters", () => {
  const widget = { ...newWidget("kpi", "kpi"), aiKind: "sdd" as const };
  const selected = drillIssues(
    issues,
    filters,
    widget,
    { kind: "closed", aiOnly: true, aiKind: "hgsdlc" },
    zone,
    config.aiLabels,
  );
  assert.deepEqual(new Set(selected.map((i) => i.id)), new Set(["2", "3"]));
  for (const aiKind of ["ai", "sdd", "hgsdlc"] as const) {
    const empty = reportWidget(
      issues,
      { ...filters, team: "Other" },
      { ...widget, aiKind },
      zone,
      config.aiLabels,
    );
    assert.equal(empty.counts.coverage, null);
    assert.ok(
      Object.values(empty.breakdown).every(
        (c) => c.total === 0 && c.coverage === null,
      ),
    );
    assert.equal(
      drillIssues(
        issues,
        { ...filters, team: "Other" },
        widget,
        { kind: "closed", aiOnly: true, aiKind },
        zone,
        config.aiLabels,
      ).length,
      0,
    );
  }
});

test("CSV labels support aliases, whitespace, duplicates, additional AI and legacy config", () => {
  const c = loadConfig({
    AI_LABEL: "old-ai",
    AI_LABELS: "OTHER, OTHER",
    AI_SDD_LABELS: "FD_SDD, ALT_SDD, FD_SDD",
    AI_HGSDLC_LABELS: "FD_HGSDLC",
  });
  assert.deepEqual(c.aiLabels, {
    ai: ["OTHER", "FD_SDD", "ALT_SDD", "FD_HGSDLC"],
    sdd: ["FD_SDD", "ALT_SDD"],
    hgsdlc: ["FD_HGSDLC"],
  });
  assert.equal(
    count([issue("alias", ["FD_SDD", "ALT_SDD", "FD_SDD"])], c.aiLabels, "sdd")
      .ai,
    1,
  );
  assert.equal(count([issue("other", ["OTHER"])], c.aiLabels).ai, 1);
  assert.equal(count([issue("other", ["OTHER"])], c.aiLabels, "sdd").ai, 0);
  assert.ok(!c.aiLabels.ai.includes("old-ai"));
  assert.ok(loadConfig({ AI_LABEL: "old-ai" }).aiLabels.ai.includes("old-ai"));
  assert.throws(() => loadConfig({ AI_LABELS: " , " }), /AI_LABELS/);
});

test("old persisted dashboards receive default AI method, new method persists", () => {
  const store = new Store(":memory:", config.sourceDefaults);
  try {
    const old = defaultDashboard();
    const payload = JSON.parse(JSON.stringify(old));
    for (const widget of payload.widgets) delete widget.aiKind;
    store.db
      .prepare("UPDATE dashboards SET payload=?")
      .run(JSON.stringify(payload));
    const upgraded = store.dashboards()[0];
    assert.ok(upgraded.widgets.every((w) => w.aiKind === "ai"));
    upgraded.widgets[0].aiKind = "hgsdlc";
    store.saveDashboard(upgraded, upgraded.id);
    assert.equal(store.dashboard(upgraded.id)!.widgets[0].aiKind, "hgsdlc");
  } finally {
    store.close();
  }
});

test("demo contains SDD, autonomous, overlapping and non-AI tasks", () => {
  const demo = demoIssues(zone, config.aiLabels);
  assert.equal(demo.length, 440);
  assert.ok(
    demo.some(
      (i) =>
        isAi(i, config.aiLabels, "sdd") && !isAi(i, config.aiLabels, "hgsdlc"),
    ),
  );
  assert.ok(
    demo.some(
      (i) =>
        isAi(i, config.aiLabels, "hgsdlc") && !isAi(i, config.aiLabels, "sdd"),
    ),
  );
  assert.ok(
    demo.some(
      (i) =>
        isAi(i, config.aiLabels, "hgsdlc") && isAi(i, config.aiLabels, "sdd"),
    ),
  );
  assert.ok(demo.some((i) => !isAi(i, config.aiLabels)));
});

test("HTTP API: union, both method selections, flow scope and persisted settings", async () => {
  const store = new Store(":memory:", config.sourceDefaults);
  store.success(config.source, issues);
  const sync = new SyncService(store, config);
  const server = createApp(store, config, sync).listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  async function post(path: string, body: unknown, method = "POST") {
    const response = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }
  try {
    const dashboard = { ...defaultDashboard(), filters };
    for (const aiKind of ["ai", "sdd", "hgsdlc"] as AiKind[]) {
      const widget = { ...newWidget("kpi", aiKind), aiKind };
      const report = await post("/report", { filters, widgets: [widget] });
      assert.equal(report.status, 200);
      assert.equal(report.data.widgets[0].counts.ai, aiKind === "ai" ? 3 : 2);
      const drill = await post("/issues", {
        filters,
        widget,
        drill: { aiOnly: true },
      });
      assert.equal(drill.data.total, report.data.widgets[0].counts.ai);
    }
    const flow = { ...newWidget("flow", "flow"), scope: "hgsdlc" };
    const flowReport = await post("/report", { filters, widgets: [flow] });
    assert.equal(
      flowReport.data.widgets[0].buckets.reduce(
        (sum: number, b: { closed: number }) => sum + b.closed,
        0,
      ),
      2,
    );
    const sdd = await post("/issues", {
      filters,
      widget: dashboard.widgets[0],
      drill: { aiOnly: true, aiKind: "sdd" },
    });
    assert.equal(sdd.data.total, 2);
    const created = await post("/dashboards", {
      ...dashboard,
      widgets: [{ ...dashboard.widgets[0], aiKind: "hgsdlc" }],
    });
    assert.equal(created.data.widgets[0].aiKind, "hgsdlc");
    const invalid = await post("/report", {
      filters,
      widgets: [{ ...dashboard.widgets[0], aiKind: "unknown" }],
    });
    assert.equal(invalid.status, 400);
    const status = await (await fetch(base + "/status")).json();
    assert.deepEqual(status.aiLabels, config.aiLabels);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});
