import { test } from "node:test";
import assert from "node:assert/strict";
import { DateTime } from "luxon";
import {
  count,
  drillIssues,
  range,
  reportWidget,
} from "../server/analytics.ts";
import { defaultFilters, newWidget, type Issue } from "../shared/model.ts";
const zone = "Europe/Moscow";
const filters = {
  ...defaultFilters,
  preset: "custom" as const,
  from: "2026-04-01",
  to: "2026-04-30",
};
const w = newWidget("coverage", "test");
export const issue = (id: string, changes: Partial<Issue> = {}): Issue => ({
  id,
  key: `TEST-${id}`,
  summary: "Тест",
  project: "TEST",
  type: "Задача",
  team: "Платформа",
  assignee: "Анна",
  labels: [],
  created: "2026-04-05T10:00:00Z",
  resolved: "2026-04-20T10:00:00Z",
  status: "Закрыто",
  url: "https://jira.example.com",
  ...changes,
});
test("coverage 14/40 = 35%; both drill-down selections match", () => {
  const issues = Array.from({ length: 40 }, (_, i) =>
    issue(String(i), { labels: i < 14 ? ["ai-pdlc"] : [] }),
  );
  const result = reportWidget(issues, filters, w, zone, "ai-pdlc");
  assert.deepEqual(result.counts, { ai: 14, total: 40, coverage: 35 });
  assert.equal(
    drillIssues(
      issues,
      filters,
      w,
      { kind: "closed", aiOnly: true },
      zone,
      "ai-pdlc",
    ).length,
    14,
  );
  assert.equal(
    drillIssues(
      issues,
      filters,
      w,
      { kind: "closed", aiOnly: false },
      zone,
      "ai-pdlc",
    ).length,
    40,
  );
});
test("empty period and zero denominator produce null instead of 0%", () => {
  assert.deepEqual(count([], "ai-pdlc"), { ai: 0, total: 0, coverage: null });
  const data = reportWidget(
    [issue("1", { resolved: null })],
    filters,
    w,
    zone,
    "ai-pdlc",
  );
  assert.equal(data.counts.coverage, null);
  assert.ok(data.buckets.every((b) => b.coverage === null));
});
test("created before period, closed inside: included only in closed flow", () => {
  const issues = [
    issue("1", { created: "2025-12-01T00:00:00Z", labels: ["ai-pdlc"] }),
  ];
  const data = reportWidget(
    issues,
    filters,
    newWidget("flow", "flow"),
    zone,
    "ai-pdlc",
  );
  assert.equal(data.counts.ai, 1);
  assert.equal(data.created, 0);
  assert.equal(
    data.buckets.reduce((s, b) => s + b.closed, 0),
    1,
  );
  assert.equal(
    data.buckets.reduce((s, b) => s + b.created, 0),
    0,
  );
});
test("Moscow inclusive day boundaries and partial weekly buckets", () => {
  const issues = [
    issue("1", { resolved: "2026-03-31T21:00:00Z" }),
    issue("2", { resolved: "2026-04-30T20:59:59Z" }),
    issue("3", { resolved: "2026-04-30T21:00:00Z" }),
    issue("4", { resolved: "2026-03-31T20:59:59Z" }),
  ];
  const data = reportWidget(issues, filters, w, zone, "ai-pdlc");
  assert.equal(data.counts.total, 2);
  assert.equal(
    data.buckets.reduce((n, b) => n + b.total, 0),
    2,
  );
  for (const bucket of data.buckets)
    assert.equal(
      drillIssues(
        issues,
        filters,
        w,
        { kind: "closed", aiOnly: false, bucket: bucket.key },
        zone,
        "ai-pdlc",
      ).length,
      bucket.total,
    );
});
test("widget filters intersect global filters, do not overwrite them", () => {
  const issues = [issue("1"), issue("2", { team: "Продукт" })];
  const widget = { ...w, filters: { ...w.filters, team: "Продукт" } };
  assert.equal(
    reportWidget(
      issues,
      { ...filters, team: "Платформа" },
      widget,
      zone,
      "ai-pdlc",
    ).counts.total,
    0,
  );
});
test("monthly flow, AI scope, missing attributes and group drill-down", () => {
  const issues = [
    issue("1", {
      labels: ["ai-pdlc"],
      team: "Без команды",
      assignee: "Без исполнителя",
      resolved: null,
    }),
    issue("2", { labels: ["ai-pdlc"] }),
    issue("3"),
  ];
  const widget = {
    ...newWidget("flow", "w"),
    interval: "month" as const,
    scope: "ai" as const,
  };
  const result = reportWidget(issues, filters, widget, zone, "ai-pdlc");
  assert.equal(result.buckets[0].created, 2);
  assert.equal(result.buckets[0].closed, 1);
  const table = reportWidget(issues, filters, w, zone, "ai-pdlc");
  for (const g of table.groups)
    assert.equal(
      drillIssues(
        issues,
        filters,
        w,
        { kind: "closed", group: g.name, aiOnly: true },
        zone,
        "ai-pdlc",
      ).length,
      g.ai,
    );
});
test("presets are relative to reporting timezone; invalid dates rejected", () => {
  assert.deepEqual(
    range(
      { ...defaultFilters, preset: "30d" },
      zone,
      DateTime.fromISO("2026-04-30T22:00:00Z"),
    ),
    { from: "2026-04-02", to: "2026-05-01" },
  );
  assert.throws(() => range({ ...filters, from: "2026-02-30" }, zone));
  assert.throws(() => range({ ...filters, from: "2027-01-01" }, zone));
});

test("period outside all issue dates is empty for coverage and both flows", () => {
  const emptyFilters = { ...filters, from: "2030-01-01", to: "2030-01-31" };
  const data = reportWidget(
    [issue("1", { labels: ["ai-pdlc"] })],
    emptyFilters,
    w,
    zone,
    "ai-pdlc",
  );
  assert.deepEqual(data.counts, { ai: 0, total: 0, coverage: null });
  assert.equal(data.created, 0);
  assert.ok(
    data.buckets.every(
      (b) => b.closed === 0 && b.created === 0 && b.coverage === null,
    ),
  );
});
