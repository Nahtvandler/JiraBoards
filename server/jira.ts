import { setTimeout as delay } from "node:timers/promises";
import { jqlFingerprint } from "./config.ts";
import { DateTime } from "luxon";
import type { Config } from "./config.ts";
import type { Issue, SyncProgress, Component } from "../shared/model.ts";
import {
  jiraLogger,
  connectionFailure,
  retryableConnectionError,
  errorDetails,
  type DiagnosticLogger,
} from "./diagnostics.ts";

type JiraIssue = { id: string; key: string; fields: Record<string, unknown> };
const textValue = (value: unknown): string | null => {
  if (typeof value === "string") return value.trim() || null;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return (
      textValue(obj.name) ??
      textValue(obj.value) ??
      textValue(obj.displayName) ??
      (obj.team ? textValue(obj.team) : null)
    );
  }
  return null;
};
const timestamp = (value: unknown): string | null =>
  typeof value === "string" && DateTime.fromISO(value).isValid
    ? DateTime.fromISO(value).toUTC().toISO()
    : null;
function normalizeComponents(value: unknown): Component[] | undefined {
  if (value === undefined || value === null) return undefined;
  const invalid = () =>
    new Error(
      "Jira вернула некорректное поле components. Выгрузка не сохранена.",
    );
  if (!Array.isArray(value)) throw invalid();
  return value.map((item) => {
    if (!item || typeof item !== "object") throw invalid();
    const component = item as Record<string, unknown>;
    if (
      !/^[0-9]+$/.test(String(component.id ?? "")) ||
      typeof component.name !== "string"
    )
      throw invalid();
    return { id: String(component.id), name: component.name };
  });
}
export function normalizeIssue(raw: JiraIssue, config: Config): Issue {
  const f = raw.fields;
  const project = f.project as { key?: string } | undefined;
  const assignee = f.assignee as {
    accountId?: string;
    name?: string;
    displayName?: string;
  } | null;
  const created = timestamp(f.created);
  if (!raw.id || !raw.key || !created)
    throw new Error(
      "Jira вернула задачу без ID, ключа или корректной даты создания.",
    );
  if (f.resolutiondate && !timestamp(f.resolutiondate))
    throw new Error("Jira вернула некорректную дату закрытия.");
  return {
    id: String(raw.id),
    key: raw.key,
    summary: textValue(f.summary) ?? raw.key,
    project: project?.key ?? "",
    type: textValue(f.issuetype) ?? "Без типа",
    team:
      (config.JIRA_TEAM_FIELD ? textValue(f[config.JIRA_TEAM_FIELD]) : null) ??
      config.projectTeams[project?.key ?? ""] ??
      "Без команды",
    // Keep identities distinct even when display names coincide.
    assignee: assignee
      ? `${assignee.displayName ?? "Исполнитель"} · ${assignee.accountId ?? assignee.name ?? "unknown"}`
      : "Без исполнителя",
    labels: Array.isArray(f.labels)
      ? f.labels.filter((x): x is string => typeof x === "string")
      : [],
    components: normalizeComponents(f.components),
    created,
    resolved: timestamp(f.resolutiondate),
    status: textValue(f.status) ?? "Без статуса",
    url: `${config.JIRA_URL}/browse/${encodeURIComponent(raw.key)}`,
  };
}
export async function fetchJira(
  config: Config,
  fetcher: typeof fetch = fetch,
  options: {
    logger?: DiagnosticLogger;
    wait?: (ms: number) => Promise<unknown>;
    signal?: AbortSignal;
    onProgress?: (progress: SyncProgress) => void;
  } = {},
): Promise<Issue[]> {
  const log = options.logger ?? jiraLogger(config);
  const wait = async (ms: number) => {
    options.signal?.throwIfAborted();
    if (options.wait) await options.wait(ms);
    else await delay(ms, undefined, { signal: options.signal });
    options.signal?.throwIfAborted();
  };
  const queryHash = jqlFingerprint(config.JIRA_JQL);
  log.debug("jira.query", {
    queryHash,
    ...(config.JIRA_LOG_JQL ? { jql: config.JIRA_JQL } : {}),
  });
  const fields = [
    "summary",
    "project",
    "issuetype",
    "assignee",
    "labels",
    "components",
    "created",
    "resolutiondate",
    "status",
    ...(config.JIRA_TEAM_FIELD ? [config.JIRA_TEAM_FIELD] : []),
  ];
  const authorization =
    config.JIRA_TYPE === "cloud"
      ? `Basic ${Buffer.from(`${config.JIRA_EMAIL}:${config.JIRA_TOKEN}`).toString("base64")}`
      : `Bearer ${config.JIRA_TOKEN}`;
  const path =
    config.JIRA_TYPE === "cloud"
      ? "/rest/api/3/search/jql"
      : "/rest/api/2/search";
  const issues = new Map<string, Issue>();
  let startAt = 0,
    nextPageToken: string | undefined;
  const seenTokens = new Set<string>();
  for (let page = 0; page < 10000; page++) {
    options.signal?.throwIfAborted();
    const payload = {
      jql: config.JIRA_JQL,
      ...(config.JIRA_TYPE === "datacenter" ? { validateQuery: true } : {}),
      fields,
      maxResults: 100,
      ...(config.JIRA_TYPE === "cloud"
        ? nextPageToken
          ? { nextPageToken }
          : {}
        : { startAt }),
    };
    const request = {
      method: "POST",
      url: `${config.JIRA_URL}${path}`,
      jiraType: config.JIRA_TYPE,
      queryHash,
      page: page + 1,
      ...(config.JIRA_TYPE === "datacenter" ? { startAt } : {}),
      timeoutMs: 30000,
    };
    let response: Response | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      const started = Date.now();
      log.debug("jira.request", {
        ...request,
        attempt: attempt + 1,
        ...(config.JIRA_LOG_JQL ? { body: payload } : {}),
      });
      try {
        response = await fetcher(`${config.JIRA_URL}${path}`, {
          method: "POST",
          redirect: "error",
          headers: {
            Authorization: authorization,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          signal: options.signal
            ? AbortSignal.any([options.signal, AbortSignal.timeout(30000)])
            : AbortSignal.timeout(30000),
        });
      } catch (error) {
        options.signal?.throwIfAborted();
        const retrying = attempt < 2 && retryableConnectionError(error);
        const delayMs = 500 * 2 ** attempt;
        log.warn("jira.connection_failed", {
          ...request,
          attempt: attempt + 1,
          elapsedMs: Date.now() - started,
          retrying,
          ...(retrying ? { retryInMs: delayMs } : {}),
          causes: errorDetails(error),
          proxyConfigured: Boolean(
            process.env.HTTPS_PROXY ||
            process.env.HTTP_PROXY ||
            process.env.https_proxy ||
            process.env.http_proxy,
          ),
          extraCaConfigured: Boolean(process.env.NODE_EXTRA_CA_CERTS),
        });
        if (retrying) {
          await wait(delayMs);
          continue;
        }
        throw new Error(connectionFailure(error), { cause: error });
      }
      log.debug("jira.response", {
        ...request,
        attempt: attempt + 1,
        status: response.status,
        elapsedMs: Date.now() - started,
        requestId:
          response.headers.get("x-arequestid") ??
          response.headers.get("x-request-id"),
      });
      if (response.ok) break;
      if ((response.status === 429 || response.status >= 500) && attempt < 2) {
        const retry = response.headers.get("retry-after");
        const delay = retry
          ? /^\d+$/.test(retry)
            ? Number(retry) * 1000
            : Date.parse(retry) - Date.now()
          : 1000 * 2 ** attempt;
        const retryInMs = Math.min(
          30000,
          Math.max(0, Number.isFinite(delay) ? delay : 1000),
        );
        log.warn("jira.http_retry", {
          ...request,
          attempt: attempt + 1,
          status: response.status,
          retryInMs,
        });
        await response.body?.cancel();
        await wait(retryInMs);
      } else {
        log.error("jira.http_failed", {
          ...request,
          attempt: attempt + 1,
          status: response.status,
          requestId:
            response.headers.get("x-arequestid") ??
            response.headers.get("x-request-id"),
          loginReason: response.headers.get("x-seraph-loginreason"),
          contentType: response.headers.get("content-type"),
        });
        const hint =
          response.status === 401
            ? "Проверьте срок действия токена и способ авторизации."
            : response.status === 403
              ? "Проверьте права учётной записи и ограничения Jira/прокси."
              : response.status === 400
                ? "Проверьте JQL и названия полей/проектов."
                : "Проверьте доступность Jira и настройки прокси.";
        throw new Error(
          `Ошибка Jira HTTP ${response.status}. ${hint} Последние успешные данные сохранены.`,
        );
      }
    }
    if (!response?.ok)
      throw new Error("Jira не ответила после повторных попыток.");
    let data: {
      issues?: JiraIssue[];
      total?: number;
      startAt?: number;
      maxResults?: number;
      isLast?: boolean;
      nextPageToken?: string;
    };
    try {
      data = await response.json();
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof SyntaxError) {
        const contentType = response.headers.get("content-type");
        log.error("jira.invalid_json", {
          ...request,
          status: response.status,
          contentType,
        });
        throw new Error(
          contentType?.includes("text/html")
            ? "Jira вернула HTML вместо JSON. Проверьте JIRA_URL, путь /jira и вход через SSO."
            : "Jira вернула некорректный JSON. Подробности в серверной консоли.",
        );
      }
      log.error("jira.body_failed", {
        ...request,
        causes: errorDetails(error),
      });
      throw new Error(connectionFailure(error), { cause: error });
    }
    options.signal?.throwIfAborted();
    if (!data || typeof data !== "object")
      throw new Error("Некорректный ответ Jira.");
    if (!Array.isArray(data.issues))
      throw new Error("Некорректный ответ Jira: отсутствует список задач.");
    const total = config.JIRA_TYPE === "datacenter" ? data.total : undefined;
    if (config.JIRA_TYPE === "datacenter") {
      if (
        typeof total !== "number" ||
        !Number.isSafeInteger(total) ||
        total < 0
      )
        throw new Error("Jira не вернула корректное число задач (total).");
      if (data.startAt !== undefined && data.startAt !== startAt) {
        log.error("jira.pagination_stalled", {
          ...request,
          returnedStartAt: data.startAt,
          total,
        });
        throw new Error(
          `Jira вернула startAt=${data.startAt} вместо ${startAt}. Выгрузка остановлена: сервер не продвигает страницу.`,
        );
      }
    }
    const before = issues.size;
    for (const raw of data.issues) {
      const issue = normalizeIssue(raw, config);
      issues.set(issue.id, issue);
    }
    const newIssues = issues.size - before;
    if (page > 0 && data.issues.length > 0 && newIssues === 0) {
      log.error("jira.pagination_stalled", {
        ...request,
        pageIssues: data.issues.length,
        loadedIssues: issues.size,
        newIssues,
        total: total ?? null,
      });
      throw new Error(
        "Jira повторяет уже загруженную страницу задач. Выгрузка остановлена; проверьте пагинацию Jira или прокси.",
      );
    }
    const progress: SyncProgress = {
      page: page + 1,
      pageIssues: data.issues.length,
      newIssues,
      loadedIssues: issues.size,
      total: total ?? null,
    };
    log.debug("jira.page_loaded", {
      ...request,
      ...progress,
      ...(data.startAt !== undefined ? { returnedStartAt: data.startAt } : {}),
      ...(data.maxResults !== undefined ? { pageLimit: data.maxResults } : {}),
    });
    options.onProgress?.(progress);
    if (config.JIRA_TYPE === "cloud") {
      if (data.isLast === true) return [...issues.values()];
      if (!data.nextPageToken) {
        if (data.isLast === false)
          throw new Error("Jira не вернула токен следующей страницы.");
        return [...issues.values()];
      }
      if (seenTokens.has(data.nextPageToken))
        throw new Error("Jira повторила токен страницы.");
      seenTokens.add(data.nextPageToken);
      nextPageToken = data.nextPageToken;
    } else {
      startAt += data.issues.length;
      if (startAt >= total!) return [...issues.values()];
      if (!data.issues.length)
        throw new Error("Jira вернула пустую страницу до конца выборки.");
    }
  }
  throw new Error("Превышен лимит страниц Jira. Сузьте базовый JQL.");
}
