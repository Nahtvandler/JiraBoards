import { z } from "zod";

export type Issue = {
  id: string;
  key: string;
  summary: string;
  project: string;
  type: string;
  team: string;
  assignee: string;
  labels: string[];
  created: string;
  resolved: string | null;
  status: string;
  url: string;
};
export const dimensionFiltersSchema = z.object({
  team: z.string().max(300).default(""),
  assignee: z.string().max(300).default(""),
  issueType: z.string().max(300).default(""),
});
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const filtersSchema = dimensionFiltersSchema.extend({
  preset: z.enum(["30d", "90d", "month", "year", "custom"]).default("90d"),
  from: date.optional(),
  to: date.optional(),
});
export const aiKindSchema = z.enum(["ai", "sdd", "hgsdlc"]);
export type AiKind = z.infer<typeof aiKindSchema>;
export type AiLabels = Record<AiKind, string[]>;
export const widgetSchema = z.object({
  id: z.string().min(1).max(100),
  type: z.enum(["kpi", "coverage", "table", "flow"]),
  title: z.string().trim().min(1).max(100),
  groupBy: z.enum(["team", "assignee"]).default("team"),
  interval: z.enum(["week", "month"]).default("week"),
  scope: z.enum(["all", "ai", "sdd", "hgsdlc"]).default("all"),
  aiKind: aiKindSchema.default("ai"),
  hideZeroRows: z.boolean().default(false),
  sortBy: z.enum(["name", "ai", "total", "coverage"]).default("total"),
  sortDirection: z.enum(["asc", "desc"]).default("desc"),
  filters: dimensionFiltersSchema.default({
    team: "",
    assignee: "",
    issueType: "",
  }),
});
const labelListSchema = z
  .array(z.string().trim().min(1).max(255))
  .max(100)
  .transform((labels) => [...new Set(labels)]);
export const sourceSettingsSchema = z
  .object({
    jql: z.string().trim().min(1, "Укажите JQL").max(20000),
    aiLabels: labelListSchema,
    sddLabels: labelListSchema,
    hgsdlcLabels: labelListSchema,
  })
  .strict()
  .refine(
    (source) =>
      source.aiLabels.length +
        source.sddLabels.length +
        source.hgsdlcLabels.length >
      0,
    "Укажите хотя бы одну AI-метку",
  );
export type SourceSettings = z.infer<typeof sourceSettingsSchema>;
export const defaultSourceSettings: SourceSettings = {
  jql: "project in (PLAT, APP, DATA) AND issuetype in (Story, Task, Bug)",
  aiLabels: ["ai-pdlc"],
  sddLabels: ["FD_SDD"],
  hgsdlcLabels: ["FD_HGSDLC"],
};
export const dashboardInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  filters: filtersSchema,
  source: sourceSettingsSchema.optional(),
  widgets: z
    .array(widgetSchema)
    .max(30)
    .refine(
      (widgets) => new Set(widgets.map((w) => w.id)).size === widgets.length,
      "ID виджетов должны быть уникальными",
    ),
});
export type Filters = z.infer<typeof filtersSchema>;
export type DimensionFilters = z.infer<typeof dimensionFiltersSchema>;
export type Widget = z.infer<typeof widgetSchema>;
export type DashboardInput = z.infer<typeof dashboardInputSchema>;
export type Dashboard = DashboardInput & {
  id: string;
  updatedAt: string;
  source: SourceSettings;
};
export type DeletedDashboard = Dashboard & { deletedAt: string };
export const emptyDimensions = { team: "", assignee: "", issueType: "" };
export const defaultFilters: Filters = { ...emptyDimensions, preset: "90d" };
export const widgetNames = {
  kpi: "Покрытие AI PDLC",
  coverage: "Динамика покрытия",
  table: "Покрытие по командам",
  flow: "Заведено / Закрыто",
};
export function newWidget(type: Widget["type"], id: string): Widget {
  return {
    id,
    type,
    title: widgetNames[type],
    groupBy: "team",
    interval: "week",
    scope: "all",
    aiKind: "ai",
    hideZeroRows: false,
    sortBy: "total",
    sortDirection: "desc",
    filters: { ...emptyDimensions },
  };
}
export function defaultDashboard(): DashboardInput {
  return {
    name: "Обзор внедрения",
    filters: { ...defaultFilters },
    widgets: [
      newWidget("kpi", "coverage-kpi"),
      newWidget("coverage", "coverage-trend"),
      newWidget("flow", "flow-chart"),
      newWidget("table", "teams"),
      {
        ...newWidget("table", "people"),
        title: "Покрытие по исполнителям",
        groupBy: "assignee",
      },
    ],
  };
}
export type Counts = { ai: number; total: number; coverage: number | null };
export type Bucket = Counts & {
  key: string;
  end: string;
  label: string;
  created: number;
  closed: number;
};
export type Group = Counts & { name: string };
export type WidgetReport = {
  id: string;
  counts: Counts;
  breakdown: Record<AiKind, Counts>;
  buckets: Bucket[];
  groups: Group[];
  created: number;
};
export type Report = {
  from: string;
  to: string;
  timezone: string;
  widgets: WidgetReport[];
};
export const drillSchema = z.object({
  kind: z.enum(["closed", "created"]).default("closed"),
  aiOnly: z.boolean().default(false),
  aiKind: aiKindSchema.optional(),
  bucket: date.optional(),
  group: z.string().max(300).optional(),
});
export type Drill = z.infer<typeof drillSchema>;
export type SyncProgress = {
  page: number;
  pageIssues: number;
  newIssues: number;
  loadedIssues: number;
  total: number | null;
};
export type SyncStatus = {
  queryHash: string;
  progress: SyncProgress | null;
  dataVersion: string;
  dashboardId: string;
  stale: boolean;
  running: boolean;
  lastSuccess: string | null;
  error: string | null;
  count: number;
  mode: "demo" | "jira";
  intervalMinutes: number;
  timezone: string;
  aiLabel: string;
  aiLabels: AiLabels;
  jiraUrl: string | null;
};
export type Options = {
  teams: string[];
  assignees: string[];
  issueTypes: string[];
};
