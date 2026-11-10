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
import type { SyncService } from "./sync.ts";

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
  app.use(express.json({ limit: "256kb" }));
  app.get("/api/status", (_req, res) => res.json(sync.status()));
  app.post("/api/sync", async (_req, res) => res.json(await sync.run()));
  app.get("/api/options", (_req, res) => {
    const issues = store.issues(config.source);
    const unique = (field: "team" | "assignee" | "type") =>
      [...new Set(issues.map((i) => i[field]))].sort((a, b) =>
        a.localeCompare(b, "ru"),
      );
    res.json({
      teams: unique("team"),
      assignees: unique("assignee"),
      issueTypes: unique("type"),
    });
  });
  app.get("/api/dashboards", (_req, res) => res.json(store.dashboards()));
  app.post("/api/dashboards", (req, res) => {
    const input = dashboardInputSchema.parse(req.body);
    range(input.filters, config.REPORT_TIMEZONE);
    res.status(201).json(store.saveDashboard(input));
  });
  app.put("/api/dashboards/:id", (req, res) => {
    if (!store.dashboard(req.params.id)) {
      res.status(404).json({ error: "Дашборд не найден." });
      return;
    }
    const input = dashboardInputSchema.parse(req.body);
    range(input.filters, config.REPORT_TIMEZONE);
    res.json(store.saveDashboard(input, req.params.id));
  });
  const reportInput = z.object({
    filters: filtersSchema,
    widgets: z.array(widgetSchema).max(30),
  });
  app.post("/api/report", (req, res) => {
    const { filters, widgets } = reportInput.parse(req.body);
    const period = range(filters, config.REPORT_TIMEZONE);
    const issues = store.issues(config.source);
    res.json({
      ...period,
      timezone: config.REPORT_TIMEZONE,
      widgets: widgets.map((w) =>
        reportWidget(
          issues,
          filters,
          w,
          config.REPORT_TIMEZONE,
          config.aiLabels,
        ),
      ),
    });
  });
  const drillInput = z.object({
    filters: filtersSchema,
    widget: widgetSchema,
    drill: drillSchema,
    page: z.number().int().min(1).max(100000).default(1),
    search: z.string().max(200).default(""),
  });
  app.post("/api/issues", (req, res) => {
    const { filters, widget, drill, page, search } = drillInput.parse(req.body);
    const all = drillIssues(
      store.issues(config.source),
      filters,
      widget,
      drill,
      config.REPORT_TIMEZONE,
      config.aiLabels,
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
      if (err instanceof ZodError) {
        res.status(400).json({
          error: "Некорректные параметры запроса.",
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
