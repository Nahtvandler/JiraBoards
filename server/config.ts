import "dotenv/config";
import { DateTime } from "luxon";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  sourceSettingsSchema,
  defaultSourceSettings,
  legacyCategories,
  type SourceSettings,
} from "../shared/model.ts";
const schema = z.object({
  DATA_MODE: z.enum(["demo", "jira"]).default("demo"),
  LOG_LEVEL: z
    .enum(["debug", "info", "warn", "error", "silent"])
    .default("info"),
  JIRA_LOG_JQL: z
    .enum(["0", "1"])
    .default("0")
    .transform((value) => value === "1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  HOST: z.string().default("127.0.0.1"),
  DB_PATH: z.string().default("./data/dashboard.sqlite"),
  BITBUCKET_URL: z.string().default(""),
  BITBUCKET_TOKEN: z.string().default(""),
  BITBUCKET_MIRROR_PATH: z.string().default("./data/git"),
  BITBUCKET_SYNC_INTERVAL_MINUTES: z.coerce
    .number()
    .min(0)
    .max(10080)
    .default(15),
  REPORT_TIMEZONE: z.string().default("Europe/Moscow"),
  AI_LABEL: z.string().trim().min(1).default("ai-pdlc"),
  AI_LABELS: z.string().default(""),
  AI_SDD_LABELS: z.string().default("FD_SDD"),
  AI_HGSDLC_LABELS: z.string().default("FD_HGSDLC"),
  SYNC_INTERVAL_MINUTES: z.coerce.number().min(0).max(10080).default(15),
  JIRA_TYPE: z.enum(["cloud", "datacenter"]).default("cloud"),
  JIRA_URL: z.string().default(""),
  JIRA_JQL: z
    .string()
    .default(
      "project in (PLAT, APP, DATA) AND issuetype in (Story, Task, Bug)",
    ),
  JIRA_EMAIL: z.string().default(""),
  JIRA_TOKEN: z.string().default(""),
  JIRA_TEAM_FIELD: z.string().default(""),
  JIRA_PROJECT_TEAMS: z.string().default("{}"),
});
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const c = schema.parse(env);
  const splitLabels = (value: string) => [
    ...new Set(
      value
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  ];
  const baseLabels = splitLabels(c.AI_LABELS.trim() ? c.AI_LABELS : c.AI_LABEL);
  if (!baseLabels.length)
    throw new Error("AI_LABELS должен содержать хотя бы одну метку.");
  const sdd = splitLabels(c.AI_SDD_LABELS),
    hgsdlc = splitLabels(c.AI_HGSDLC_LABELS);
  const categories = [
    "AI_LABEL",
    "AI_LABELS",
    "AI_SDD_LABELS",
    "AI_HGSDLC_LABELS",
  ].some((key) => env[key] !== undefined)
    ? legacyCategories(baseLabels, sdd, hgsdlc)
    : structuredClone(defaultSourceSettings.categories);
  if (!DateTime.now().setZone(c.REPORT_TIMEZONE).isValid)
    throw new Error("Некорректный REPORT_TIMEZONE");
  let projectTeams: Record<string, string>;
  try {
    projectTeams = z
      .record(z.string(), z.string().min(1))
      .parse(JSON.parse(c.JIRA_PROJECT_TEAMS));
  } catch {
    throw new Error(
      'JIRA_PROJECT_TEAMS должен быть JSON-объектом: {"PROJ":"Команда"}',
    );
  }
  c.JIRA_URL = c.JIRA_URL.replace(/\/+$/, "");
  c.BITBUCKET_URL = c.BITBUCKET_URL.replace(/\/+$/, "");
  if (c.BITBUCKET_URL) {
    const url = new URL(c.BITBUCKET_URL);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error("Некорректный BITBUCKET_URL");
  }
  if (c.DATA_MODE === "jira") {
    const url = new URL(c.JIRA_URL);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error("Некорректный JIRA_URL");
    if (!c.JIRA_TOKEN || (c.JIRA_TYPE === "cloud" && !c.JIRA_EMAIL))
      throw new Error("Задайте серверные JIRA_TOKEN и (для Cloud) JIRA_EMAIL");
    if (!c.JIRA_JQL.trim()) throw new Error("Задайте JIRA_JQL");
    if (c.JIRA_TEAM_FIELD && !/^customfield_\d+$/.test(c.JIRA_TEAM_FIELD))
      throw new Error("JIRA_TEAM_FIELD должен иметь вид customfield_12345");
  }
  const source = createHash("sha256")
    .update(
      JSON.stringify([
        c.DATA_MODE,
        c.JIRA_URL,
        c.JIRA_TYPE,
        c.JIRA_JQL,
        c.JIRA_TEAM_FIELD,
        projectTeams,
        ...(c.DATA_MODE === "demo"
          ? [categories.map(({ id, field, values }) => [id, field, values])]
          : []),
      ]),
    )
    .digest("hex");
  const sourceDefaults = sourceSettingsSchema.parse({
    jql: c.JIRA_JQL,
    categories,
  });
  const connectionKey = createHash("sha256")
    .update(
      JSON.stringify([
        c.DATA_MODE,
        c.JIRA_URL,
        c.JIRA_TYPE,
        c.JIRA_TEAM_FIELD,
        projectTeams,
      ]),
    )
    .digest("hex");
  return {
    ...c,
    categories,
    projectTeams,
    source,
    sourceDefaults,
    connectionKey,
  };
}
export type Config = ReturnType<typeof loadConfig>;

export function configForSource(
  config: Config,
  settings: SourceSettings,
): Config {
  const categories = settings.categories;
  const source = createHash("sha256")
    .update(
      JSON.stringify([
        config.DATA_MODE,
        config.JIRA_URL,
        config.JIRA_TYPE,
        settings.jql,
        config.JIRA_TEAM_FIELD,
        config.projectTeams,
        ...(config.DATA_MODE === "demo"
          ? [categories.map(({ id, field, values }) => [id, field, values])]
          : []),
      ]),
    )
    .digest("hex");
  return { ...config, JIRA_JQL: settings.jql, categories, source };
}

export function jqlFingerprint(jql: string) {
  return createHash("sha256").update(jql).digest("hex").slice(0, 12);
}
