import express from "express";
import { z, ZodError } from "zod";
import {
  dashboardInputSchema,
  drillSchema,
  filtersSchema,
  widgetSchema,
} from "../shared/model.ts";
import { drillIssues, range, reportWidget } from "./analytics.ts";
import type { Config } from "./config.ts";
import type { Store } from "./store.ts";
import { CategorySelectionError } from "../shared/categories.ts";
import { DashboardNotFound, type SyncService } from "./sync.ts";

export function createApp(store: Store, config: Config, sync: SyncService) {
  const app = express();
  app.disable("x-powered-by");
  // Single-origin application, no permissive CORS. Reject browser cross-site mutations.
  app.use("/api", (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      req.headers["sec-fetch-site"] === "cross-site"
    ) {
      res.status(403).json({ error: "Запрос с другого сайта запрещён." });
      return;
    }
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      !req.is("application/json")
    ) {
      res.status(415).json({ error: "Ожидается application/json." });
      return;
    }
    next();
  });
  app.use(express.json({ limit: "1mb" }));
  const dashboardId = (value: unknown) =>
    z.string().min(1).max(100).optional().parse(value);
  app.get("/api/status", (req, res) =>
    res.json(sync.status(dashboardId(req.query.dashboardId))),
  );
  app.post("/api/sync", async (req, res) =>
    res.json(await sync.run(dashboardId(req.body?.dashboardId))),
  );
  app.get("/api/options", (req, res) => {
    const issues = sync.issues(dashboardId(req.query.dashboardId));
    const unique = (field: "team" | "assignee" | "type") =>
      [...new Set(issues.map((i) => i[field]))].sort((a, b) =>
        a.localeCompare(b, "ru"),
      );
    res.json({
      teams: unique("team"),
      assignees: unique("assignee"),
      issueTypes: unique("type"),
      components: [
        ...new Map(
          issues.flatMap((issue) =>
            (issue.components ?? []).map(
              (component) =>
                [
                  `${issue.project}:${component.id}`,
                  { ...component, project: issue.project },
                ] as const,
            ),
          ),
        ).values(),
      ].sort(
        (a, b) =>
          a.name.localeCompare(b.name, "ru") ||
          a.project.localeCompare(b.project),
      ),
    });
  });
  app.get("/api/dashboards", (_req, res) => res.json(store.dashboards()));
  app.get("/api/dashboards/deleted", (_req, res) =>
    res.json(store.deletedDashboards()),
  );
  app.delete("/api/dashboards/:id", (req, res) => {
    const dashboard = store.dashboard(req.params.id);
    if (!dashboard || !store.deleteDashboard(dashboard.id)) {
      res.status(404).json({ error: "Дашборд не найден." });
      return;
    }
    sync.cancelUnused();
    res.json({
      deleted: { id: dashboard.id, name: dashboard.name },
      dashboards: store.dashboards(),
    });
  });
  app.post("/api/dashboards/:id/restore", (req, res) => {
    const dashboard = store.restoreDashboard(req.params.id);
    if (!dashboard) {
      res.status(404).json({ error: "Дашборд не найден." });
      return;
    }
    res.json(dashboard);
    const status = sync.status(dashboard.id);
    if (status.stale || status.fieldsPending || !status.lastSuccess)
      void sync.run(dashboard.id, "restore");
    else if (status.git?.pending) void sync.gitSync.run(dashboard.id);
  });
  app.post("/api/dashboards", (req, res) => {
    const input = dashboardInputSchema.parse(req.body);
    range(input.filters, config.REPORT_TIMEZONE);
    const dashboard = store.saveDashboard(input);
    res.status(201).json(dashboard);
    const status = sync.status(dashboard.id);
    if (!status.lastSuccess || status.fieldsPending)
      void sync.run(dashboard.id, "new-dashboard");
    else if (status.git?.pending) void sync.gitSync.run(dashboard.id);
  });
  app.put("/api/dashboards/:id", (req, res) => {
    const previous = store.dashboard(req.params.id);
    if (!previous) {
      res.status(404).json({ error: "Дашборд не найден." });
      return;
    }
    const input = dashboardInputSchema.parse(req.body);
    range(input.filters, config.REPORT_TIMEZONE);
    const previousQuery = sync.configuration(previous.id).source;
    sync.remember(previous.id);
    const dashboard = store.saveDashboard(input, req.params.id);
    res.json(dashboard);
    sync.cancelUnused();
    if (
      JSON.stringify(previous.source.bitbucket) !==
      JSON.stringify(dashboard.source.bitbucket)
    )
      void sync.gitSync.run(dashboard.id);
    // Category rules use cached fields; an old snapshot may need components.
    if (
      previousQuery !== sync.configuration(dashboard.id).source ||
      sync.status(dashboard.id).fieldsPending
    )
      void sync.run(dashboard.id, "settings");
  });
  const reportInput = z.object({
    dashboardId: z.string().min(1).max(100).optional(),
    filters: filtersSchema,
    widgets: z.array(widgetSchema).max(30),
  });
  app.post("/api/report", (req, res) => {
    const { filters, widgets, dashboardId } = reportInput.parse(req.body);
    const queryConfig = sync.configuration(dashboardId);
    const period = range(filters, config.REPORT_TIMEZONE);
    const issues = sync.issues(dashboardId);
    res.json({
      ...period,
      timezone: config.REPORT_TIMEZONE,
      widgets: widgets.map((w) =>
        reportWidget(
          issues,
          filters,
          w,
          config.REPORT_TIMEZONE,
          queryConfig.categories,
        ),
      ),
    });
  });
  const drillInput = z.object({
    dashboardId: z.string().min(1).max(100).optional(),
    filters: filtersSchema,
    widget: widgetSchema,
    drill: drillSchema,
    page: z.number().int().min(1).max(100000).default(1),
    search: z.string().max(200).default(""),
  });
  app.post("/api/issues", (req, res) => {
    const { filters, widget, drill, page, search, dashboardId } =
      drillInput.parse(req.body);
    const queryConfig = sync.configuration(dashboardId);
    const all = drillIssues(
      sync.issues(dashboardId),
      filters,
      widget,
      drill,
      config.REPORT_TIMEZONE,
      queryConfig.categories,
    );
    const q = search.trim().toLocaleLowerCase("ru");
    const issues = q
      ? all.filter((i) =>
          `${i.key} ${i.summary} ${i.assignee}`
            .toLocaleLowerCase("ru")
            .includes(q),
        )
      : all;
    const pageSize = 25;
    res.json({
      total: issues.length,
      selectionTotal: all.length,
      page,
      pageSize,
      issues: issues.slice((page - 1) * pageSize, page * pageSize),
    });
  });
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "API не найден." });
  });
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      if (err instanceof CategorySelectionError) {
        res.status(400).json({ error: err.message });
        return;
      }
      if (err instanceof DashboardNotFound) {
        res.status(404).json({ error: err.message });
        return;
      }
      if (err instanceof ZodError) {
        res.status(400).json({
          error: err.issues[0]?.message ?? "Некорректные параметры запроса.",
          details: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
        });
        return;
      }
      if (
        err instanceof Error &&
        err.message.startsWith("Укажите корректный период")
      ) {
        res.status(400).json({ error: err.message });
        return;
      }
      if (err instanceof SyntaxError) {
        res.status(400).json({ error: "Некорректный JSON." });
        return;
      }
      console.error(
        "Request failed:",
        err instanceof Error ? err.name : "UnknownError",
      );
      res
        .status(500)
        .json({ error: "Не удалось выполнить запрос. Попробуйте ещё раз." });
    },
  );
  return app;
}
