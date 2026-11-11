import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import { count, drillIssues, reportWidget } from "../server/analytics.ts";
import { loadConfig } from "../server/config.ts";
import { Store } from "../server/store.ts";
import { SyncService } from "../server/sync.ts";
import { createApp } from "../server/app.ts";
import { demoIssues } from "../server/demo.ts";
import { normalizeIssue, fetchJira } from "../server/jira.ts";
import {
  matchesCategory,
  matchesCategories,
  componentDataMessage,
} from "../shared/categories.ts";
import {
  defaultFilters,
  defaultDashboard,
  newWidget,
  sourceSettingsSchema,
  type Category,
  type Issue,
  type Widget,
} from "../shared/model.ts";
import { renderPdfReport } from "../src/pdf-report.tsx";

const zone = "Europe/Moscow";
const filters = {
  ...defaultFilters,
  preset: "custom" as const,
  from: "2026-04-01",
  to: "2026-04-30",
};
const categories: Category[] = [
  { id: "sdd", name: "SDD", field: "labels", values: ["FD_SDD", "ALT_SDD"] },
  { id: "hgsdlc", name: "HGSDLC", field: "labels", values: ["FD_HGSDLC"] },
  { id: "backend", name: "Backend", field: "components", values: ["10001"] },
];
const issue = (
  id: string,
  labels: string[],
  changes: Partial<Issue> = {},
): Issue => ({
  id,
  key: `APP-${id}`,
  summary: "Категории",
  project: "APP",
  type: "Task",
  team: "Platform",
  assignee: "Anna",
  labels,
  components: [],
  created: "2026-04-05T12:00:00Z",
  resolved: "2026-04-20T12:00:00Z",
  status: "Done",
  url: `https://jira.example.com/browse/APP-${id}`,
  ...changes,
});
const issues = [
  issue("1", ["FD_SDD"], { components: [{ id: "10001", name: "Backend" }] }),
  issue("2", ["FD_HGSDLC"]),
  issue("3", ["FD_SDD", "FD_HGSDLC"], { created: "2025-01-01T12:00:00Z" }),
  issue("4", [], { components: [{ id: "10001", name: "Backend" }] }),
  issue("5", []),
  issue("6", ["FD_SDD"], { resolved: null }),
];
const closed = issues.filter((i) => i.resolved);
const config = () =>
  loadConfig({
    DATA_MODE: "jira",
    JIRA_URL: "https://jira.example.com",
    JIRA_TOKEN: "server-only-token",
    JIRA_EMAIL: "server@example.com",
    SYNC_INTERVAL_MINUTES: "0",
  });

test("categories form a union across fields; multiple selections retain every denominator and deduplicate overlaps", () => {
  assert.deepEqual(count(closed, categories), {
    matched: 4,
    total: 5,
    coverage: 80,
  });
  assert.deepEqual(count(closed, categories, ["sdd", "hgsdlc"]), {
    matched: 3,
    total: 5,
    coverage: 60,
  });
  assert.deepEqual(count(closed, categories, ["sdd"]), {
    matched: 2,
    total: 5,
    coverage: 40,
  });
  assert.deepEqual(count(closed, categories, []), {
    matched: 0,
    total: 5,
    coverage: 0,
  });
  assert.equal(
    matchesCategory(issue("case", ["fd_sdd"]), categories[0]),
    false,
  );
  assert.equal(matchesCategory(issue("short", ["SDD"]), categories[0]), false);
  assert.equal(
    count([issue("aliases", ["FD_SDD", "ALT_SDD", "FD_SDD"])], categories, [
      "sdd",
    ]).matched,
    1,
  );
});

test("KPI, trends and tables have matching category drill-downs and category-specific breakdowns", () => {
  for (const type of ["kpi", "coverage", "table"] as const)
    for (const categoryIds of [
      null,
      ["sdd"],
      ["hgsdlc"],
      ["backend"],
      ["sdd", "hgsdlc"],
    ]) {
      const widget = { ...newWidget(type, type), categoryIds };
      const report = reportWidget(issues, filters, widget, zone, categories);
      assert.equal(report.counts.total, 5);
      const selected = drillIssues(
        issues,
        filters,
        widget,
        { kind: "closed", matchedOnly: true },
        zone,
        categories,
      );
      assert.equal(selected.length, report.counts.matched);
      assert.equal(
        drillIssues(
          issues,
          filters,
          widget,
          { kind: "closed", matchedOnly: false },
          zone,
          categories,
        ).length,
        5,
      );
      assert.deepEqual(
        Object.keys(report.breakdown),
        categories
          .filter((c) => categoryIds === null || categoryIds.includes(c.id))
          .map((c) => c.id),
      );
      for (const group of report.groups)
        assert.equal(
          drillIssues(
            issues,
            filters,
            widget,
            { kind: "closed", matchedOnly: true, group: group.name },
            zone,
            categories,
          ).length,
          group.matched,
        );
      for (const bucket of report.buckets)
        assert.equal(
          drillIssues(
            issues,
            filters,
            widget,
            { kind: "closed", matchedOnly: true, bucket: bucket.key },
            zone,
            categories,
          ).length,
          bucket.matched,
        );
    }
});

test("flow independently counts creation and resolution for the whole source and any selected category union", () => {
  for (const interval of ["week", "month"] as const)
    for (const scope of ["all", "categories"] as const)
      for (const categoryIds of [
        null,
        ["sdd"],
        ["backend"],
        ["sdd", "hgsdlc"],
      ]) {
        const widget = {
          ...newWidget("flow", "flow"),
          interval,
          scope,
          categoryIds,
        };
        const report = reportWidget(issues, filters, widget, zone, categories);
        for (const kind of ["created", "closed"] as const) {
          const tasks = drillIssues(
            issues,
            filters,
            widget,
            { kind, matchedOnly: scope !== "all" },
            zone,
            categories,
          );
          assert.equal(
            report.buckets.reduce((sum, b) => sum + b[kind], 0),
            tasks.length,
          );
          for (const bucket of report.buckets)
            assert.equal(
              drillIssues(
                issues,
                filters,
                widget,
                { kind, matchedOnly: scope !== "all", bucket: bucket.key },
                zone,
                categories,
              ).length,
              bucket[kind],
            );
        }
      }
});

test("breakdown overrides selected category while preserving global and widget filters", () => {
  const widget = { ...newWidget("kpi", "kpi"), categoryIds: ["sdd"] };
  assert.deepEqual(
    drillIssues(
      issues,
      filters,
      widget,
      { kind: "closed", matchedOnly: true, categoryIds: ["hgsdlc"] },
      zone,
      categories,
    ).map((i) => i.id),
    ["2", "3"],
  );
  const empty = reportWidget(
    issues,
    { ...filters, team: "Other" },
    widget,
    zone,
    categories,
  );
  assert.equal(empty.counts.coverage, null);
  assert.equal(empty.breakdown.sdd.coverage, null);
  assert.equal(
    drillIssues(
      issues,
      { ...filters, team: "Other" },
      widget,
      { kind: "closed", matchedOnly: true },
      zone,
      categories,
    ).length,
    0,
  );
});

test("component IDs distinguish identical names in different projects, and Jira includes the field in both API variants", async () => {
  const raw = {
    id: "1",
    key: "APP-1",
    fields: {
      summary: "Test",
      project: { key: "APP" },
      labels: ["FD_SDD"],
      components: [
        { id: "10001", name: "Backend" },
        { id: 10002, name: "Other" },
      ],
      created: "2026-04-01T12:00:00Z",
      resolutiondate: null,
    },
  };
  const normalized = normalizeIssue(raw, config());
  assert.deepEqual(normalized.components, [
    { id: "10001", name: "Backend" },
    { id: "10002", name: "Other" },
  ]);
  assert.equal(
    matchesCategory(
      issue("same-name", [], {
        components: [{ id: "20001", name: "Backend" }],
      }),
      categories[2],
    ),
    false,
  );
  for (const JIRA_TYPE of ["cloud", "datacenter"] as const) {
    const c = { ...config(), JIRA_TYPE };
    const fetched = await fetchJira(c, (async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      assert.ok(body.fields.includes("components"));
      return new Response(
        JSON.stringify({ issues: [raw], total: 1, startAt: 0, isLast: true }),
      );
    }) as typeof fetch);
    assert.deepEqual(fetched[0].components, normalized.components);
  }
});

test("old caches cannot silently render component coverage as zero; label-only widgets and whole-source flow still work", () => {
  const old = issues.map(({ components: _components, ...rest }) => rest);
  const widget = {
    ...newWidget("table", "components"),
    categoryIds: ["backend"],
  };
  const pending = reportWidget(old, filters, widget, zone, categories);
  assert.equal(pending.unavailableReason, componentDataMessage);
  assert.equal(pending.counts.coverage, null);
  assert.equal(
    reportWidget(
      old,
      filters,
      { ...widget, categoryIds: ["sdd"] },
      zone,
      categories,
    ).counts.matched,
    2,
  );
  assert.equal(
    reportWidget(
      old,
      filters,
      { ...widget, type: "flow", scope: "all" },
      zone,
      categories,
    ).unavailableReason,
    undefined,
  );
  assert.throws(
    () =>
      drillIssues(
        old,
        filters,
        widget,
        { kind: "closed", matchedOnly: true },
        zone,
        categories,
      ),
    /компонент/,
  );
  const knownEmpty = reportWidget(
    issues.map((i) => ({ ...i, components: [] })),
    filters,
    widget,
    zone,
    categories,
  );
  assert.equal(knownEmpty.unavailableReason, undefined);
  assert.equal(knownEmpty.counts.matched, 0);
});

test("legacy environment labels preserve aliases and additional labels as ordinary categories", () => {
  const c = loadConfig({
    AI_LABEL: "old-ai",
    AI_LABELS: "OTHER, OTHER",
    AI_SDD_LABELS: "FD_SDD, ALT_SDD, FD_SDD",
    AI_HGSDLC_LABELS: "FD_HGSDLC",
  });
  assert.deepEqual(c.categories.find((c) => c.id === "sdd")!.values, [
    "FD_SDD",
    "ALT_SDD",
  ]);
  assert.deepEqual(c.categories.find((c) => c.id === "legacy-ai")!.values, [
    "OTHER",
  ]);
  assert.equal(
    count([issue("alias", ["FD_SDD", "ALT_SDD"])], c.categories, ["sdd"])
      .matched,
    1,
  );
  assert.equal(count([issue("other", ["OTHER"])], c.categories).matched, 1);
  assert.equal(
    count([issue("other", ["OTHER"])], c.categories, ["sdd"]).matched,
    0,
  );
  assert.ok(
    loadConfig({ AI_LABEL: "old-ai" }).categories.some((c) =>
      c.values.includes("old-ai"),
    ),
  );
  assert.throws(() => loadConfig({ AI_LABELS: " , " }), /AI_LABELS/);
});

test("SQLite migrates legacy source, selected methods, flow scopes and sorting once without losing dashboard IDs or cache", () => {
  const directory = mkdtempSync(join(tmpdir(), "jira-category-migration-"));
  const path = join(directory, "db.sqlite");
  let store = new Store(path);
  try {
    const original = store.dashboards()[0];
    const payload = {
      ...original,
      source: {
        jql: "project = APP",
        aiLabels: ["old-ai"],
        sddLabels: ["FD_SDD"],
        hgsdlcLabels: ["FD_HGSDLC"],
      },
      widgets: original.widgets.map((w, i) => {
        const { categoryIds: _ids, ...legacy } = w;
        return {
          ...legacy,
          aiKind: i === 0 ? "sdd" : "ai",
          scope: i === 2 ? "hgsdlc" : "all",
          sortBy: i === 3 ? "ai" : "total",
        };
      }),
    };
    store.db
      .prepare("UPDATE dashboards SET payload=? WHERE id=?")
      .run(JSON.stringify(payload), original.id);
    store.success("legacy-cache", issues);
    store.bindSource(original.id, "connection", "legacy-cache");
    store.close();
    store = new Store(path);
    const migrated = store.dashboard(original.id)!;
    assert.equal(migrated.id, original.id);
    assert.equal(migrated.updatedAt, original.updatedAt);
    assert.deepEqual(migrated.widgets[0].categoryIds, ["sdd"]);
    assert.deepEqual(migrated.widgets[2].categoryIds, ["hgsdlc"]);
    assert.equal(migrated.widgets[2].scope, "categories");
    assert.equal(migrated.widgets[3].sortBy, "matched");
    assert.deepEqual(
      migrated.source.categories.find((c) => c.id === "legacy-ai")!.values,
      ["old-ai"],
    );
    assert.equal(store.cachedSource(original.id, "connection"), "legacy-cache");
    assert.equal(store.issues("legacy-cache").length, issues.length);
    const renamed = {
      ...migrated,
      source: {
        ...migrated.source,
        categories: migrated.source.categories.map((c) => ({
          ...c,
          name: `Новое ${c.name}`,
        })),
      },
    };
    store.saveDashboard(renamed, migrated.id);
    store.close();
    store = new Store(path);
    assert.deepEqual(store.dashboard(migrated.id)!.widgets[0].categoryIds, [
      "sdd",
    ]);
    assert.ok(
      store
        .dashboard(migrated.id)!
        .source.categories[0].name.startsWith("Новое"),
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true });
  }
});

test("disabled legacy methods migrate to an explicitly empty selection, and category-free dashboards remain valid", () => {
  const directory = mkdtempSync(join(tmpdir(), "jira-empty-migration-"));
  const path = join(directory, "db.sqlite");
  let store = new Store(path);
  try {
    const d = store.dashboards()[0];
    const { categoryIds: _ids, ...legacy } = d.widgets[0];
    store.db.prepare("UPDATE dashboards SET payload=? WHERE id=?").run(
      JSON.stringify({
        ...d,
        source: {
          jql: d.source.jql,
          aiLabels: ["other"],
          sddLabels: [],
          hgsdlcLabels: [],
        },
        widgets: [{ ...legacy, aiKind: "sdd" }],
      }),
      d.id,
    );
    store.close();
    store = new Store(path);
    assert.deepEqual(store.dashboard(d.id)!.widgets[0].categoryIds, []);
    const empty = store.saveDashboard({
      ...defaultDashboard(),
      source: { jql: "project = APP", categories: [] },
    });
    assert.deepEqual(empty.source.categories, []);
    assert.equal(
      reportWidget(
        issues,
        filters,
        newWidget("flow", "flow"),
        zone,
        [],
      ).buckets.reduce((sum, b) => sum + b.closed, 0),
      5,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true });
  }
});

test("category validation rejects duplicate IDs/names, invalid fields, empty values and ambiguous component names", () => {
  for (const rules of [
    [categories[0], categories[0]],
    [categories[0], { ...categories[1], name: "sdd" }],
    [{ ...categories[0], values: [] }],
    [{ ...categories[2], values: ["Backend"] }],
    [{ ...categories[0], field: "arbitrary-script" }],
  ])
    assert.equal(
      sourceSettingsSchema.safeParse({
        jql: "project = APP",
        categories: rules,
      }).success,
      false,
    );
  assert.deepEqual(
    sourceSettingsSchema.parse({
      jql: "project = APP",
      categories: [{ ...categories[0], values: [" FD_SDD ", "FD_SDD"] }],
    }).categories[0].values,
    ["FD_SDD"],
  );
});

test("demo supports arbitrary overlapping label and component categories, plus unmatched tasks", () => {
  const demo = demoIssues(zone, categories);
  assert.equal(demo.length, 440);
  for (const category of categories)
    assert.ok(demo.some((i) => matchesCategory(i, category)));
  assert.ok(
    demo.some(
      (i) =>
        matchesCategory(i, categories[0]) && matchesCategory(i, categories[1]),
    ),
  );
  assert.ok(demo.some((i) => !matchesCategories(i, categories)));
  assert.ok(demo.every((i) => Array.isArray(i.components)));
});

test("HTTP category selections, component options, migration, validation and cached recalculation share the same rules", async () => {
  const c = config();
  const store = new Store(":memory:", c.sourceDefaults);
  const d = store.dashboards()[0];
  store.saveDashboard({ ...d, source: { ...d.source, categories } }, d.id);
  store.success(c.source, issues);
  let downloads = 0;
  const sync = new SyncService(store, c, async () => {
    downloads++;
    return issues;
  });
  const server = createApp(store, c, sync).listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const request = async (path: string, body?: unknown, method = "POST") => {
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
  };
  try {
    for (const ids of [null, ["sdd"], ["backend"], ["sdd", "hgsdlc"]]) {
      const widget = { ...newWidget("kpi", "kpi"), categoryIds: ids };
      const report = await request("/report", { filters, widgets: [widget] });
      assert.equal(report.status, 200);
      assert.equal(
        (
          await request("/issues", {
            filters,
            widget,
            drill: { matchedOnly: true },
          })
        ).data.total,
        report.data.widgets[0].counts.matched,
      );
    }
    const options = (await request("/options")).data;
    assert.deepEqual(options.components, [
      { id: "10001", name: "Backend", project: "APP" },
    ]);
    const selected = {
      ...store.dashboard(d.id)!,
      filters,
      widgets: [
        {
          ...newWidget("table", "table"),
          categoryIds: ["backend"],
          sortBy: "matched",
          hideZeroRows: true,
        },
      ],
    };
    const saved = await request(`/dashboards/${d.id}`, selected, "PUT");
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.data.widgets[0].categoryIds, ["backend"]);
    assert.equal(downloads, 0);
    const renamed = {
      ...saved.data,
      source: {
        ...saved.data.source,
        categories: categories.map((category) => ({
          ...category,
          name: `Другое ${category.name}`,
        })),
      },
    };
    assert.equal(
      (await request(`/dashboards/${d.id}`, renamed, "PUT")).status,
      200,
    );
    assert.equal(downloads, 0);
    assert.equal(
      (
        await request(
          `/dashboards/${d.id}`,
          {
            ...renamed,
            source: {
              ...renamed.source,
              categories: categories.filter(
                (category) => category.id !== "backend",
              ),
            },
          },
          "PUT",
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await request("/report", {
          filters,
          widgets: [
            { ...newWidget("table", "unknown"), categoryIds: ["unknown"] },
          ],
        })
      ).status,
      400,
    );
    const status = (await request("/status")).data;
    assert.equal(status.fieldsPending, false);
    assert.ok(status.categories);
    assert.equal(status.aiLabels, undefined);
    const report = (
      await request("/report", { filters, widgets: saved.data.widgets })
    ).data;
    const html = renderPdfReport({
      dashboard: saved.data,
      report,
      status,
      generatedAt: "2026-04-21T12:00:00Z",
    });
    assert.ok(html.includes("Backend"));
    assert.ok(html.includes("10001"));
    assert.ok(!html.includes("Все AI"));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sync.stop();
    store.close();
  }
});

test("introducing component categories through HTTP refreshes an old cache once and coalesces source updates", async () => {
  const c = config();
  const store = new Store(":memory:", c.sourceDefaults);
  const d = store.dashboards()[0];
  store.success(
    c.source,
    issues.map(({ components: _c, ...rest }) => rest),
  );
  let calls = 0,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sync = new SyncService(store, c, async () => {
    calls++;
    await gate;
    return issues;
  });
  const server = createApp(store, c, sync).listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const update = async () =>
    fetch(`${base}/dashboards/${d.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...d, source: { ...d.source, categories } }),
    });
  try {
    assert.equal((await update()).status, 200);
    assert.equal(sync.status(d.id).fieldsPending, true);
    assert.equal((await update()).status, 200);
    assert.equal(calls, 1);
    assert.equal(
      reportWidget(
        sync.issues(d.id),
        filters,
        { ...newWidget("kpi", "kpi"), categoryIds: ["backend"] },
        zone,
        categories,
      ).unavailableReason,
      componentDataMessage,
    );
    release();
    await sync.run(d.id);
    assert.equal(calls, 1);
    assert.equal(sync.status(d.id).fieldsPending, false);
    assert.equal(
      reportWidget(
        sync.issues(d.id),
        filters,
        { ...newWidget("kpi", "kpi"), categoryIds: ["backend"] },
        zone,
        categories,
      ).counts.matched,
      2,
    );
    const options = await (
      await fetch(`${base}/options?dashboardId=${d.id}`)
    ).json();
    assert.deepEqual(options.components, [
      { id: "10001", name: "Backend", project: "APP" },
    ]);
  } finally {
    release();
    await sync.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test("very old dashboards without source settings preserve the original default label", () => {
  const directory = mkdtempSync(join(tmpdir(), "jira-source-migration-"));
  const path = join(directory, "db.sqlite");
  let store = new Store(path);
  try {
    const d = store.dashboards()[0];
    const { source: _source, ...old } = d;
    store.db
      .prepare("UPDATE dashboards SET payload=? WHERE id=?")
      .run(JSON.stringify(old), d.id);
    store.close();
    store = new Store(path);
    assert.ok(
      store
        .dashboard(d.id)!
        .source.categories.some((c) => c.values.includes("ai-pdlc")),
    );
    assert.equal(
      count(
        [issue("original", ["ai-pdlc"])],
        store.dashboard(d.id)!.source.categories,
      ).matched,
      1,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true });
  }
});

test("demo source keys ignore category renaming while field/value changes regenerate demo data", () => {
  const c = loadConfig({});
  const store = new Store(":memory:", c.sourceDefaults);
  try {
    const d = store.dashboards()[0];
    const sync = new SyncService(store, c);
    const key = sync.configuration(d.id).source;
    store.saveDashboard(
      {
        ...d,
        source: {
          ...d.source,
          categories: d.source.categories.map((category) => ({
            ...category,
            name: `New ${category.name}`,
          })),
        },
      },
      d.id,
    );
    assert.equal(sync.configuration(d.id).source, key);
    store.saveDashboard(
      {
        ...d,
        source: {
          ...d.source,
          categories: d.source.categories.map((category) => ({
            ...category,
            values: ["different"],
          })),
        },
      },
      d.id,
    );
    assert.notEqual(sync.configuration(d.id).source, key);
  } finally {
    store.close();
  }
});

test("malformed component payload rejects incomplete Jira data", () => {
  assert.throws(
    () =>
      normalizeIssue(
        {
          id: "1",
          key: "APP-1",
          fields: {
            created: "2026-04-01T12:00:00Z",
            components: [{ name: "Missing ID" }],
          },
        },
        config(),
      ),
    /components/,
  );
});
