import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drillIssues, reportWidget } from "../server/analytics.ts";
import { Store } from "../server/store.ts";
import { SyncService } from "../server/sync.ts";
import { loadConfig } from "../server/config.ts";
import {
  defaultFilters,
  newWidget,
  widgetSchema,
  type Issue,
  type Widget,
} from "../shared/model.ts";
import { defaultSourceSettings } from "../shared/model.ts";
const defaultCategories = defaultSourceSettings.categories;
import { renderPdfReport } from "../src/pdf-report.tsx";

const filters = {
  ...defaultFilters,
  preset: "custom" as const,
  from: "2026-04-01",
  to: "2026-04-30",
};
const zone = "Europe/Moscow";
const definitions: [string, string[][]][] = [
  ["Альфа", [["FD_SDD"], [], [], []]],
  ["Бета", [["FD_HGSDLC"], []]],
  ["Гамма", [["FD_SDD", "FD_HGSDLC"], ["FD_SDD"], []]],
  ["Дельта", [[]]],
];
const issues: Issue[] = definitions.flatMap(([name, labels]) =>
  labels.map((value, index) => ({
    id: `${name}-${index}`,
    key: `${name}-${index}`,
    summary: "Тест",
    project: "TEST",
    type: "Задача",
    team: name,
    assignee: name,
    labels: value,
    created: "2026-04-01T12:00:00Z",
    resolved: "2026-04-15T12:00:00Z",
    status: "Закрыто",
    url: "https://jira.example.com",
  })),
);
const report = (widget: Widget) =>
  reportWidget(issues, filters, widget, zone, defaultCategories);

test("team and person tables sort all four columns in both directions with stable name ties", () => {
  const expected: Record<Widget["sortBy"], [string[], string[]]> = {
    name: [
      ["Альфа", "Бета", "Гамма", "Дельта"],
      ["Дельта", "Гамма", "Бета", "Альфа"],
    ],
    matched: [
      ["Бета", "Дельта", "Альфа", "Гамма"],
      ["Гамма", "Альфа", "Бета", "Дельта"],
    ],
    total: [
      ["Дельта", "Бета", "Гамма", "Альфа"],
      ["Альфа", "Гамма", "Бета", "Дельта"],
    ],
    coverage: [
      ["Бета", "Дельта", "Альфа", "Гамма"],
      ["Гамма", "Альфа", "Бета", "Дельта"],
    ],
  };
  for (const groupBy of ["team", "assignee"] as const) {
    for (const sortBy of ["name", "matched", "total", "coverage"] as const) {
      for (const [index, sortDirection] of (
        ["asc", "desc"] as const
      ).entries()) {
        const widget = {
          ...newWidget("table", "table"),
          categoryIds: ["sdd"],
          groupBy,
          sortBy,
          sortDirection,
        };
        assert.deepEqual(
          report(widget).groups.map((g) => g.name),
          expected[sortBy][index],
          `${groupBy}/${sortBy}/${sortDirection}`,
        );
      }
    }
  }
});

test("zero hiding follows the selected method without changing denominators, coverage or drill-down", () => {
  const expected = {
    ai: ["Альфа", "Бета", "Гамма"],
    sdd: ["Альфа", "Гамма"],
    hgsdlc: ["Бета", "Гамма"],
  };
  for (const groupBy of ["team", "assignee"] as const) {
    for (const aiKind of ["ai", "sdd", "hgsdlc"] as const) {
      const visible = {
        ...newWidget("table", "table"),
        groupBy,
        categoryIds: aiKind === "ai" ? null : [aiKind],
        sortBy: "name" as const,
        sortDirection: "asc" as const,
      };
      const hidden = { ...visible, hideZeroRows: true };
      const before = report(visible),
        after = report(hidden);
      assert.deepEqual(
        after.groups.map((g) => g.name),
        expected[aiKind],
      );
      assert.deepEqual(after.counts, before.counts);
      assert.deepEqual(after.buckets, before.buckets);
      assert.deepEqual(after.breakdown, before.breakdown);
      for (const group of after.groups) {
        assert.deepEqual(
          group,
          before.groups.find((g) => g.name === group.name),
        );
        const tasks = drillIssues(
          issues,
          filters,
          hidden,
          { kind: "closed", group: group.name, matchedOnly: false },
          zone,
          defaultCategories,
        );
        assert.equal(tasks.length, group.total);
      }
    }
  }
});

test("all-zero and empty selections return no visible table rows without invalid percentages", () => {
  const widget = { ...newWidget("table", "table"), hideZeroRows: true };
  const noAi = reportWidget(
    issues.map((i) => ({ ...i, labels: [] })),
    filters,
    widget,
    zone,
    defaultCategories,
  );
  assert.deepEqual(noAi.groups, []);
  assert.equal(noAi.counts.total, 10);
  assert.equal(noAi.counts.coverage, 0);
  const empty = reportWidget([], filters, widget, zone, defaultCategories);
  assert.deepEqual(empty.groups, []);
  assert.equal(empty.counts.coverage, null);
});

test("legacy widgets keep their old display and each widget's table options survive SQLite reopening", () => {
  const directory = mkdtempSync(join(tmpdir(), "pdlc-table-"));
  let store: Store | undefined;
  try {
    const path = join(directory, "db.sqlite");
    store = new Store(path);
    const dashboard = store.dashboards()[0];
    const {
      hideZeroRows: _hide,
      sortBy: _sort,
      sortDirection: _direction,
      ...legacy
    } = newWidget("table", "legacy");
    const parsed = widgetSchema.parse(legacy);
    assert.equal(parsed.hideZeroRows, false);
    assert.equal(parsed.sortBy, "total");
    assert.equal(parsed.sortDirection, "desc");
    const custom = {
      ...newWidget("table", "people"),
      groupBy: "assignee" as const,
      hideZeroRows: true,
      sortBy: "coverage" as const,
      sortDirection: "asc" as const,
    };
    const saved = store.saveDashboard(
      { ...dashboard, widgets: [parsed, custom] },
      dashboard.id,
    );
    store.close();
    store = new Store(path);
    assert.deepEqual(store.dashboard(saved.id)!.widgets, [parsed, custom]);
    assert.equal(
      widgetSchema.safeParse({ ...custom, sortBy: "unknown" }).success,
      false,
    );
    assert.equal(
      widgetSchema.safeParse({ ...custom, sortDirection: "down" }).success,
      false,
    );
  } finally {
    store?.close();
    rmSync(directory, { recursive: true });
  }
});

test("PDF table preserves the hidden-zero selection and saved sort order", () => {
  const config = loadConfig({});
  const store = new Store(":memory:", config.sourceDefaults);
  try {
    const widget = {
      ...newWidget("table", "pdf-table"),
      groupBy: "assignee" as const,
      categoryIds: ["sdd"],
      hideZeroRows: true,
      sortBy: "coverage" as const,
      sortDirection: "desc" as const,
    };
    const dashboard = { ...store.dashboards()[0], filters, widgets: [widget] };
    const html = renderPdfReport({
      dashboard,
      report: {
        from: filters.from,
        to: filters.to,
        timezone: zone,
        widgets: [report(widget)],
      },
      status: new SyncService(store, config).status(),
      generatedAt: "2026-04-20T12:00:00Z",
    });
    assert.ok(html.includes("Строки с 0 SDD скрыты"));
    assert.ok(html.includes("Сортировка: Покрытие, по убыванию"));
    const table = html.split("<tbody>")[1].split("</tbody>")[0];
    assert.ok(table.indexOf("Гамма") < table.indexOf("Альфа"));
    assert.ok(!table.includes("Бета"));
    assert.ok(!table.includes("Дельта"));
    assert.match(
      table,
      /<td>2<\/td><td>3<\/td>/,
      "coverage denominator is the original three closed issues",
    );
  } finally {
    store.close();
  }
});
