import { test } from "node:test";
import assert from "node:assert/strict";
import { DateTime } from "luxon";
import {
  defaultDashboard,
  defaultSourceSettings,
  type Dashboard,
  type Issue,
  type Report,
} from "../shared/model.ts";
import { reportWidget } from "../server/analytics.ts";
import { loadConfig } from "../server/config.ts";
import { Store } from "../server/store.ts";
import { SyncService } from "../server/sync.ts";
import {
  pdfFilename,
  renderPdfReport,
  type PdfSnapshot,
} from "../src/pdf-report.tsx";

function fixture(): PdfSnapshot {
  const config = loadConfig({});
  const store = new Store(":memory:", config.sourceDefaults);
  try {
    const dashboard: Dashboard = {
      ...defaultDashboard(),
      source: structuredClone(defaultSourceSettings),
      id: "pdf",
      updatedAt: "2026-04-16T12:00:00Z",
      name: 'Внедрение <script>alert("x")</script>',
    };
    dashboard.filters = {
      ...dashboard.filters,
      preset: "custom",
      from: "2026-04-01",
      to: "2026-04-30",
      team: "Платформа",
    };
    dashboard.widgets[2].scope = "categories";
    dashboard.widgets[2].categoryIds = ["sdd"];
    const issues: Issue[] = Array.from({ length: 37 }, (_, i) => ({
      id: String(i),
      key: `TEST-${i}`,
      summary: "Тест",
      project: "TEST",
      type: "Задача",
      team: "Платформа",
      assignee: `Исполнитель ${i}`,
      labels:
        i < 7
          ? [dashboard.source.categories.find((c) => c.id === "sdd")!.values[0]]
          : [],
      created: "2026-04-01T12:00:00Z",
      resolved: "2026-04-15T12:00:00Z",
      status: "Закрыто",
      url: "https://jira.example.com",
    }));
    store.success(config.source, issues);
    const status = new SyncService(store, config).status();
    const report: Report = {
      from: "2026-04-01",
      to: "2026-04-30",
      timezone: "Europe/Moscow",
      widgets: dashboard.widgets.map((widget) =>
        reportWidget(
          issues,
          dashboard.filters,
          widget,
          "Europe/Moscow",
          status.categories,
          DateTime.fromISO("2026-04-16"),
        ),
      ),
    };
    return { dashboard, report, status, generatedAt: "2026-04-16T12:00:00Z" };
  } finally {
    store.close();
  }
}

test("PDF snapshot includes all table rows, Unicode, applied filters and only the selected flow scope", () => {
  const snapshot = fixture();
  const html = renderPdfReport(snapshot);
  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(html.includes("01.04.2026 — 30.04.2026"));
  assert.ok(html.includes("Команда: Платформа"));
  for (let i = 0; i < 37; i++) assert.ok(html.includes(`Исполнитель ${i}`));
  assert.ok(html.includes("<svg"), "vector charts remain sharp in PDF");
  assert.ok(html.includes("<thead>"));
  const flow = html.split("Заведено / Закрыто")[1].split("</section>")[0];
  assert.match(
    flow,
    /Заведено <strong>7<\/strong>/,
    "summary must match SDD bars, not all 37 created issues",
  );
  assert.match(flow, /Закрыто <strong>7<\/strong>/);
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(!html.includes("<iframe"));
  assert.ok(!html.includes("<link"), "export has no external styles or fonts");
  assert.ok(!/[<>:"/\\|?*\u0000-\u001f]/.test(pdfFilename(snapshot)));
});

test("PDF explicitly distinguishes stale, failed and incomplete source snapshots", () => {
  const snapshot = fixture();
  snapshot.status.stale = true;
  snapshot.status.error =
    "internal diagnostics and credentials should not be printed";
  snapshot.status.running = true;
  snapshot.dashboard.source.jql =
    'project = "NEW" AND text ~ "</pre><script>evil()</script>"';
  let html = renderPdfReport(snapshot);
  assert.ok(html.includes("Данные получены по предыдущему JQL"));
  assert.ok(html.includes("Последняя попытка обновления завершилась ошибкой"));
  assert.ok(html.includes("В момент экспорта выполнялось обновление"));
  assert.ok(!html.includes(snapshot.status.error));
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;/pre&gt;&lt;script&gt;"));
  snapshot.status.lastSuccess = null;
  html = renderPdfReport(snapshot);
  assert.ok(html.includes("Нулевые показатели не означают отсутствие задач"));
});

test("PDF supports an empty dashboard and rejects an incomplete widget report", () => {
  const snapshot = fixture();
  snapshot.report.widgets = [];
  assert.throws(
    () => renderPdfReport(snapshot),
    /Дождитесь загрузки всех виджетов/,
  );
  snapshot.dashboard.widgets = [];
  assert.ok(renderPdfReport(snapshot).includes("В дашборде пока нет виджетов"));
});
