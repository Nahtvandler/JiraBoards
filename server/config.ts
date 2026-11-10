import "dotenv/config";
import { DateTime } from "luxon";
import { createHash } from "node:crypto";
import { z } from "zod";
const schema = z.object({
  DATA_MODE: z.enum(["demo", "jira"]).default("demo"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  HOST: z.string().default("127.0.0.1"),
  DB_PATH: z.string().default("./data/dashboard.sqlite"),
  REPORT_TIMEZONE: z.string().default("Europe/Moscow"),
  AI_LABEL: z.string().min(1).default("ai-pdlc"),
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
      ]),
    )
    .digest("hex");
  return { ...c, projectTeams, source };
}
export type Config = ReturnType<typeof loadConfig>;
