import { z } from "zod";

const patterns = z.array(z.string().trim().min(1).max(300)).min(1).max(30);
const paths = patterns.refine(
  (items) =>
    items.every(
      (p) =>
        !p.startsWith("/") &&
        !p.split("/").includes("..") &&
        !/[\0\r\n]/.test(p),
    ),
  "Укажите относительные маски путей без ..",
);
export const defaultOpenSpecRule = {
  id: "openspec",
  include: ["openspec/changes/**", "openspec/specs/**"],
  exclude: [
    "**/templates/**",
    "**/examples/**",
    "**/README.md",
    "**/AGENTS.md",
  ],
  contains: "",
};
export const gitRuleSchema = z
  .object({
    id: z
      .string()
      .regex(
        /^[a-z][a-z0-9_-]{0,49}$/,
        "ID признака: строчные латинские буквы, цифры, _ и -",
      ),
    include: paths,
    exclude: paths.or(z.tuple([])).default([]),
    contains: z.string().max(500).default(""),
  })
  .strict();
export const gitRepositorySchema = z
  .object({
    project: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_~-]{1,100}$/, "Укажите ключ проекта Bitbucket"),
    slug: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_.-]{1,100}$/, "Укажите slug репозитория")
      .refine((s) => s !== "." && s !== ".."),
    baseBranch: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .default("main")
      .refine(
        (s) =>
          !/[\s\x00-\x1f~^:?*\[\\]/.test(s) &&
          !s.includes("..") &&
          !s.includes("@{") &&
          !s.startsWith("-") &&
          !s.startsWith("/") &&
          !s.endsWith("/") &&
          !s.endsWith(".") &&
          !s
            .split("/")
            .some((p) => !p || p.startsWith(".") || p.endsWith(".lock")),
        "Некорректная базовая ветка",
      ),
    branches: patterns.default(["**"]),
    rules: z
      .array(gitRuleSchema)
      .min(1)
      .max(20)
      .default([defaultOpenSpecRule])
      .refine(
        (rules) => new Set(rules.map((r) => r.id)).size === rules.length,
        "ID признаков в репозитории должны быть уникальными",
      ),
  })
  .strict();
export const bitbucketSettingsSchema = z
  .object({
    months: z.union([z.literal(3), z.literal(6), z.literal(12)]).default(3),
    repositories: z
      .array(gitRepositorySchema)
      .max(20)
      .refine(
        (repos) =>
          new Set(
            repos.map(
              (r) => `${r.project.toLowerCase()}/${r.slug.toLowerCase()}`,
            ),
          ).size === repos.length,
        "Репозитории не должны повторяться",
      ),
  })
  .strict();
export type GitRule = z.infer<typeof gitRuleSchema>;
export type GitRepository = z.infer<typeof gitRepositorySchema>;
export type BitbucketSettings = z.infer<typeof bitbucketSettingsSchema>;
export type GitEvidence = {
  issueKey: string;
  signal: string;
  repository: string;
  branch: string;
  commit: string;
  path: string;
  linkedBy: "commit" | "branch";
  ruleVersion: string;
};
export type GitStatus = {
  running: boolean;
  pending: boolean;
  lastSuccess: string | null;
  error: string | null;
  repositories: number;
  months: number;
  version: string;
};
export const categoryFieldName = (field: string) =>
  field === "labels"
    ? "Метки"
    : field === "components"
      ? "Компоненты (ID)"
      : "Признаки Git";
