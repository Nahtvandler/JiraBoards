import { z } from "zod";
import {
  bitbucketSettingsSchema,
  type GitEvidence,
  type GitStatus,
} from "./git.ts";

export type Component = { id: string; name: string };
export type Issue = {
  id: string;
  key: string;
  summary: string;
  project: string;
  type: string;
  team: string;
  assignee: string;
  labels: string[];
  // Missing on old cached snapshots; [] explicitly means no components.
  components?: Component[];
  signals?: string[];
  signalEvidence?: GitEvidence[];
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
const valuesSchema = z
  .array(z.string().trim().min(1).max(255))
  .max(100)
  .transform((values) => [...new Set(values)]);
export const categorySchema = z
  .object({
    id: z.string().min(1).max(100),
    name: z.string().trim().min(1, "Укажите название категории").max(80),
    field: z.enum(["labels", "components", "signals"]),
    values: valuesSchema.refine(
      (values) => values.length > 0,
      "Укажите хотя бы одно значение",
    ),
  })
  .strict()
  .superRefine((category, ctx) => {
    if (
      category.field === "components" &&
      category.values.some((value) => !/^\d+$/.test(value))
    )
      ctx.addIssue({
        code: "custom",
        path: ["values"],
        message: "Выберите компоненты из списка или укажите их числовые ID.",
      });
  });
export type Category = z.infer<typeof categorySchema>;
const canonicalSourceSchema = z
  .object({
    jql: z.string().trim().min(1, "Укажите JQL").max(20000),
    categories: z.array(categorySchema).max(30),
    bitbucket: bitbucketSettingsSchema.optional(),
  })
  .strict()
  .superRefine((source, ctx) => {
    if (
      new Set(source.categories.map((c) => c.id)).size !==
      source.categories.length
    )
      ctx.addIssue({
        code: "custom",
        path: ["categories"],
        message: "ID категорий должны быть уникальными.",
      });
    if (
      new Set(source.categories.map((c) => c.name.toLocaleLowerCase("ru")))
        .size !== source.categories.length
    )
      ctx.addIssue({
        code: "custom",
        path: ["categories"],
        message: "Названия категорий должны быть уникальными.",
      });
  });
// Only the input adapter knows the previous AI-specific model. Its output is canonical.
export function legacyCategories(
  ai: string[],
  sdd: string[],
  hgsdlc: string[],
): Category[] {
  return [
    { id: "sdd", name: "SDD", field: "labels" as const, values: sdd },
    { id: "hgsdlc", name: "HGSDLC", field: "labels" as const, values: hgsdlc },
    { id: "legacy-ai", name: "AI PDLC", field: "labels" as const, values: ai },
  ].filter((c) => c.values.length > 0);
}
const oldSourceSchema = z
  .object({
    jql: z.string(),
    aiLabels: valuesSchema,
    sddLabels: valuesSchema,
    hgsdlcLabels: valuesSchema,
  })
  .strict()
  .transform((old) => ({
    jql: old.jql,
    categories: legacyCategories(old.aiLabels, old.sddLabels, old.hgsdlcLabels),
  }));
export const sourceSettingsSchema = z.preprocess((value) => {
  if (value && typeof value === "object" && !("categories" in value)) {
    const old = oldSourceSchema.safeParse(value);
    if (old.success) return old.data;
  }
  return value;
}, canonicalSourceSchema);
export type SourceSettings = z.infer<typeof sourceSettingsSchema>;
export const defaultSourceSettings: SourceSettings = {
  jql: "project in (PLAT, APP, DATA) AND issuetype in (Story, Task, Bug)",
  categories: [
    { id: "sdd", name: "SDD", field: "labels", values: ["FD_SDD"] },
    { id: "hgsdlc", name: "HGSDLC", field: "labels", values: ["FD_HGSDLC"] },
  ],
};
const categoryIdsSchema = z
  .array(z.string().min(1).max(100))
  .max(30)
  .transform((ids) => [...new Set(ids)]);
export const widgetSchema = z.preprocess(
  (value) => {
    if (!value || typeof value !== "object") return value;
    const old = value as Record<string, unknown>;
    if ("categoryIds" in old)
      return { ...old, sortBy: old.sortBy === "ai" ? "matched" : old.sortBy };
    const method = old.type === "flow" ? old.scope : old.aiKind;
    return {
      ...old,
      categoryIds: method === "sdd" || method === "hgsdlc" ? [method] : null,
      scope:
        old.scope === "ai" || old.scope === "sdd" || old.scope === "hgsdlc"
          ? "categories"
          : old.scope,
      sortBy: old.sortBy === "ai" ? "matched" : old.sortBy,
    };
  },
  z.object({
    id: z.string().min(1).max(100),
    type: z.enum(["kpi", "coverage", "table", "flow"]),
    title: z.string().trim().min(1).max(100),
    groupBy: z.enum(["team", "assignee"]).default("team"),
    interval: z.enum(["week", "month"]).default("week"),
    scope: z.enum(["all", "categories"]).default("all"),
    categoryIds: categoryIdsSchema.nullable().default(null),
    hideZeroRows: z.boolean().default(false),
    sortBy: z.enum(["name", "matched", "total", "coverage"]).default("total"),
    sortDirection: z.enum(["asc", "desc"]).default("desc"),
    filters: dimensionFiltersSchema.default({
      team: "",
      assignee: "",
      issueType: "",
    }),
  }),
);
export type Widget = z.infer<typeof widgetSchema>;
export function unknownCategoryIds(
  widgets: Widget[],
  categories: Category[],
): string[] {
  const ids = new Set(categories.map((c) => c.id));
  return [
    ...new Set(
      widgets.flatMap((w) => w.categoryIds ?? []).filter((id) => !ids.has(id)),
    ),
  ];
}
export const dashboardInputSchema = z
  .object({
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
  })
  .superRefine((dashboard, ctx) => {
    if (
      dashboard.source &&
      unknownCategoryIds(dashboard.widgets, dashboard.source.categories).length
    )
      ctx.addIssue({
        code: "custom",
        path: ["widgets"],
        message:
          "Виджет использует удалённую или неизвестную категорию. Сначала измените выбор категорий в виджете.",
      });
  });
export type Filters = z.infer<typeof filtersSchema>;
export type DimensionFilters = z.infer<typeof dimensionFiltersSchema>;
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
  kpi: "Доля категорий",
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
    categoryIds: null,
    hideZeroRows: false,
    sortBy: "total",
    sortDirection: "desc",
    filters: { ...emptyDimensions },
  };
}
export function defaultDashboard(): DashboardInput {
  return {
    name: "Обзор задач",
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
export type Counts = {
  matched: number;
  total: number;
  coverage: number | null;
};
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
  breakdown: Record<string, Counts>;
  buckets: Bucket[];
  groups: Group[];
  created: number;
  unavailableReason?: string;
};
export type Report = {
  from: string;
  to: string;
  timezone: string;
  widgets: WidgetReport[];
};
export const drillSchema = z.preprocess(
  (value) => {
    if (!value || typeof value !== "object") return value;
    const old = value as Record<string, unknown>;
    return {
      ...old,
      matchedOnly: old.matchedOnly ?? old.aiOnly,
      categoryIds:
        old.categoryIds ??
        (old.aiKind === "sdd" || old.aiKind === "hgsdlc"
          ? [old.aiKind]
          : undefined),
    };
  },
  z.object({
    kind: z.enum(["closed", "created"]).default("closed"),
    matchedOnly: z.boolean().default(false),
    categoryIds: categoryIdsSchema.optional(),
    bucket: date.optional(),
    group: z.string().max(300).optional(),
  }),
);
export type Drill = z.infer<typeof drillSchema>;
export type SyncProgress = {
  page: number;
  pageIssues: number;
  newIssues: number;
  loadedIssues: number;
  total: number | null;
};
export type SyncStatus = {
  git?: GitStatus;
  queryHash: string;
  progress: SyncProgress | null;
  dataVersion: string;
  dashboardId: string;
  stale: boolean;
  fieldsPending: boolean;
  running: boolean;
  lastSuccess: string | null;
  error: string | null;
  count: number;
  mode: "demo" | "jira";
  intervalMinutes: number;
  timezone: string;
  categories: Category[];
  jiraUrl: string | null;
};
export type Options = {
  teams: string[];
  assignees: string[];
  issueTypes: string[];
  components: (Component & { project: string })[];
};
