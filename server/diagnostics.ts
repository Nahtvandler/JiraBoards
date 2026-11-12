import type { Config } from "./config.ts";

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";
type Fields = Record<string, unknown>;
export type LogSink = (
  level: Exclude<LogLevel, "silent">,
  event: string,
  fields: Fields,
) => void;
export type DiagnosticLogger = Record<
  Exclude<LogLevel, "silent">,
  (event: string, fields?: Fields) => void
> & { redact: (value: string) => string };
const priority = { debug: 0, info: 1, warn: 2, error: 3, silent: 4 };

export function createLogger(
  level: LogLevel,
  secrets: string[] = [],
  context: Fields = {},
  sink?: LogSink,
): DiagnosticLogger {
  const sensitive = [...new Set(secrets.filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  const redact = (value: string) => {
    for (const secret of sensitive)
      value = value.split(secret).join("[redacted]");
    return value
      .replace(/\b(Bearer|Basic)\s+[^\s,;"'<>]+/gi, "$1 [redacted]")
      .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
      .replace(
        /([?&](?:token|access_token|api_key|password|secret)=)[^&\s"'<>]+/gi,
        "$1[redacted]",
      )
      .slice(0, 3000);
  };
  function clean(value: unknown, seen = new WeakSet<object>()): unknown {
    if (typeof value === "string") return redact(value);
    if (!value || typeof value !== "object") return value;
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    if (Array.isArray(value))
      return value.slice(0, 30).map((v) => clean(v, seen));
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [
        key,
        /authorization|cookie|token|password|secret|credential/i.test(key)
          ? "[redacted]"
          : clean(v, seen),
      ]),
    );
  }
  const write: LogSink =
    sink ??
    ((severity, event, fields) =>
      console[severity](
        `[${new Date().toISOString()}] ${severity.toUpperCase()} ${event} ${JSON.stringify(fields)}`,
      ));
  const emit =
    (severity: Exclude<LogLevel, "silent">) =>
    (event: string, fields: Fields = {}) => {
      if (priority[severity] >= priority[level])
        write(severity, event, clean({ ...context, ...fields }) as Fields);
    };
  return {
    debug: emit("debug"),
    info: emit("info"),
    warn: emit("warn"),
    error: emit("error"),
    redact,
  };
}

export function jiraLogger(
  config: Config,
  context: Fields = {},
  sink?: LogSink,
) {
  const basic = Buffer.from(
    `${config.JIRA_EMAIL}:${config.JIRA_TOKEN}`,
  ).toString("base64");
  return createLogger(
    config.LOG_LEVEL,
    [config.JIRA_TOKEN, config.JIRA_EMAIL, basic],
    context,
    sink,
  );
}

export function bitbucketLogger(
  config: Config,
  context: Fields = {},
  sink?: LogSink,
) {
  const basic = Buffer.from(
    `${config.JIRA_EMAIL}:${config.JIRA_TOKEN}`,
  ).toString("base64");
  return createLogger(
    config.LOG_LEVEL,
    [
      config.BITBUCKET_TOKEN,
      encodeURIComponent(config.BITBUCKET_TOKEN),
      config.JIRA_TOKEN,
      config.JIRA_EMAIL,
      basic,
    ],
    context,
    sink,
  );
}

// Select diagnostic fields, rather than dumping request objects or raw stacks.
export function errorDetails(error: unknown): Fields[] {
  const details: Fields[] = [],
    seen = new Set<unknown>();
  function visit(value: unknown) {
    if (
      !value ||
      typeof value !== "object" ||
      seen.has(value) ||
      details.length >= 8
    )
      return;
    seen.add(value);
    const e = value as Record<string, unknown>;
    const fields: Fields = {};
    for (const key of [
      "name",
      "code",
      "message",
      "syscall",
      "hostname",
      "address",
      "port",
    ])
      if (typeof e[key] === "string" || typeof e[key] === "number")
        fields[key] = e[key];
    details.push(fields);
    visit(e.cause);
    if (Array.isArray(e.errors)) e.errors.slice(0, 5).forEach(visit);
  }
  visit(error);
  return details.length ? details : [{ name: "UnknownError" }];
}

export function connectionFailure(error: unknown): string {
  const details = errorDetails(error);
  const codes = [
    ...new Set(
      details
        .map((d) => d.code)
        .filter(
          (v): v is string =>
            typeof v === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(v),
        ),
    ),
  ];
  const names = details.map((d) => d.name);
  let reason: string;
  if (
    codes.some((c) =>
      [
        "DEPTH_ZERO_SELF_SIGNED_CERT",
        "SELF_SIGNED_CERT_IN_CHAIN",
        "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        "UNABLE_TO_GET_ISSUER_CERT",
        "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
      ].includes(c),
    )
  )
    reason =
      "TLS: сертификат Jira или прокси не доверен. Укажите корпоративный CA через NODE_EXTRA_CA_CERTS.";
  else if (codes.includes("CERT_HAS_EXPIRED"))
    reason = "TLS: срок действия сертификата Jira или прокси истёк.";
  else if (codes.includes("CERT_NOT_YET_VALID"))
    reason =
      "TLS: сертификат ещё не действителен. Проверьте сертификат и системное время.";
  else if (codes.includes("ERR_TLS_CERT_ALTNAME_INVALID"))
    reason =
      "TLS: имя сервера не совпадает с сертификатом. Проверьте JIRA_URL.";
  else if (codes.some((c) => ["ENOTFOUND", "EAI_AGAIN"].includes(c)))
    reason =
      "Не удалось найти сервер Jira в DNS. Проверьте JIRA_URL, DNS и VPN.";
  else if (codes.includes("ECONNREFUSED"))
    reason = "Сервер отклонил соединение. Проверьте адрес, порт Jira и прокси.";
  else if (codes.some((c) => ["ENETUNREACH", "EHOSTUNREACH"].includes(c)))
    reason =
      "Нет сетевого маршрута до Jira. Проверьте VPN и доступ к корпоративной сети.";
  else if (
    names.some((n) => n === "TimeoutError" || n === "AbortError") ||
    codes.some((c) =>
      [
        "ETIMEDOUT",
        "UND_ERR_CONNECT_TIMEOUT",
        "UND_ERR_HEADERS_TIMEOUT",
        "UND_ERR_BODY_TIMEOUT",
        "ABORT_ERR",
      ].includes(c),
    )
  )
    reason =
      "Истёк таймаут запроса Jira (30 с). Проверьте доступность Jira, VPN и прокси.";
  else if (
    codes.some((c) => ["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"].includes(c))
  )
    reason = "Соединение с Jira было разорвано. Проверьте Jira, VPN и прокси.";
  else if (
    details.some(
      (d) => typeof d.message === "string" && /redirect/i.test(d.message),
    )
  )
    reason =
      "Jira перенаправила запрос. Проверьте базовый URL, путь /jira и настройки SSO.";
  else
    reason =
      "Jira недоступна. Подробная причина записана в серверной консоли; проверьте сеть, прокси и TLS.";
  return `${reason}${codes.length ? ` [${codes.join(", ")}]` : ""}`;
}

export function retryableConnectionError(error: unknown): boolean {
  const details = errorDetails(error);
  const permanent = new Set([
    "ENOTFOUND",
    "ERR_INVALID_URL",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "CERT_HAS_EXPIRED",
    "CERT_NOT_YET_VALID",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "UNABLE_TO_GET_ISSUER_CERT",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  ]);
  return !details.some(
    (d) =>
      (typeof d.code === "string" && permanent.has(d.code)) ||
      (typeof d.message === "string" && /unexpected redirect/i.test(d.message)),
  );
}
