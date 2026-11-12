import { errorDetails } from "./diagnostics.ts";

export type GitStage =
  "configuration" | "mirror" | "init" | "fetch" | "analysis" | "save";
export const gitStageName: Record<GitStage, string> = {
  configuration: "настройки подключения",
  mirror: "подготовка зеркала",
  init: "инициализация Git",
  fetch: "получение веток",
  analysis: "анализ изменений",
  save: "сохранение результата",
};

// Report switch names only; never refs, file paths, URLs or option values.
export function gitOptionNames(args: string[]): string[] {
  return args
    .map((arg) => arg.split("=", 1)[0])
    .filter((arg) => /^(?:--[a-z][a-z0-9-]*|-[a-z])$/i.test(arg))
    .slice(0, 30);
}

// execFile.message can contain the command and its stdout (including file contents).
// Keep only process metadata and stderr, and redact it at the logging boundary.
export class GitCommandError extends Error {
  readonly code?: string | number;
  readonly stderr: string;
  readonly killed: boolean;
  readonly processSignal?: string;
  readonly options: string[];
  constructor(
    readonly command: string,
    error: unknown,
    args: string[] = [],
  ) {
    super(`Git ${command} failed`);
    this.name = "GitCommandError";
    this.options = gitOptionNames(args);
    const e = (error && typeof error === "object" ? error : {}) as Record<
      string,
      unknown
    >;
    this.code =
      typeof e.code === "string" || typeof e.code === "number"
        ? e.code
        : undefined;
    this.stderr =
      typeof e.stderr === "string"
        ? e.stderr
        : Buffer.isBuffer(e.stderr)
          ? e.stderr.toString("utf8")
          : "";
    this.killed = e.killed === true;
    this.processSignal = typeof e.signal === "string" ? e.signal : undefined;
  }
}

export function gitErrorDetails(error: unknown): Record<string, unknown> {
  if (error instanceof GitCommandError)
    return {
      name: error.name,
      command: error.command,
      options: error.options,
      code: error.code,
      signal: error.processSignal,
      killed: error.killed,
      stderr: error.stderr,
    };
  return { causes: errorDetails(error) };
}

export function gitFailure(
  error: unknown,
  stage: GitStage,
): { code: string; message: string } {
  const e = error instanceof Error ? error : new Error("Unknown error");
  const code = (e as Error & { code?: unknown }).code;
  const text = error instanceof GitCommandError ? error.stderr : e.message;
  if (code === 129 && /^usage:\s+git\b/im.test(text))
    return {
      code: "GIT_ARGUMENTS",
      message:
        "Git отклонил параметры команды. Обновите приложение; имя команды и параметры без значений записаны в серверном логе bitbucket.sync.failed.",
    };
  if (/^Задайте BITBUCKET_/.test(text))
    return { code: "CONFIGURATION", message: text };
  if (/^Не найдена базовая ветка/.test(text))
    return {
      code: "BASE_BRANCH",
      message: text + ". Проверьте базовую ветку в настройках репозитория.",
    };
  if (code === "ENOENT" && error instanceof GitCommandError)
    return {
      code: "GIT_NOT_FOUND",
      message:
        "Не найден исполняемый файл Git. Установите Git 2.40+ и проверьте PATH процесса Node.js.",
    };
  if (
    code === "ENAMETOOLONG" ||
    /file\s?name (?:or extension )?(?:is )?too long|path (?:is )?too long|имя файла.*слишком.*длин|имя файла.*большую длину/i.test(
      text,
    )
  )
    return {
      code: "PATH_TOO_LONG",
      message:
        "Слишком длинный путь к Git-зеркалу или его файлам. Обновите приложение и задайте короткий абсолютный BITBUCKET_MIRROR_PATH, например C:\\jb-git на Windows, затем перезапустите сервер.",
    };
  if (
    code === "EACCES" ||
    code === "EPERM" ||
    /permission denied|access is denied|insufficient permission|could not create|cannot mkdir/i.test(
      text,
    )
  )
    return {
      code: "PERMISSION",
      message:
        "Нет прав на запуск Git или запись зеркала. Проверьте права пользователя приложения и BITBUCKET_MIRROR_PATH.",
    };
  if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
    return {
      code: "OUTPUT_LIMIT",
      message:
        "Превышен лимит вывода Git. Сузьте набор веток или глубину анализа.",
    };
  if (
    code === "ETIMEDOUT" ||
    (error instanceof GitCommandError && error.killed) ||
    /timed? out|timeout/i.test(text)
  )
    return {
      code: "TIMEOUT",
      message:
        "Истёк таймаут команды Git (5 минут). Проверьте доступность Bitbucket, прокси и размер первоначальной выгрузки.",
    };
  if (
    /certificate|ssl (?:peer|certificate)|schannel|self.signed|issuer certificate|tls.*(?:failed|error)/i.test(
      text,
    )
  )
    return {
      code: "TLS",
      message:
        "Git не доверяет TLS-сертификату Bitbucket или прокси. Проверьте сертификат и настройте CA для Git через http.sslCAInfo или GIT_SSL_CAINFO.",
    };
  if (
    /\b401\b|authentication failed|invalid credentials|could not read Username|authentication required/i.test(
      text,
    )
  )
    return {
      code: "AUTHENTICATION",
      message:
        "Bitbucket отклонил авторизацию. Проверьте BITBUCKET_TOKEN, срок его действия и поддержку Bearer-авторизации.",
    };
  if (/\b403\b|access denied|not permitted to access/i.test(text))
    return {
      code: "ACCESS_DENIED",
      message:
        "Bitbucket запретил доступ к репозиторию. Проверьте права чтения токена и ограничения прокси.",
    };
  if (
    /\b404\b|repository.*not found|does not appear to be a git repository/i.test(
      text,
    ) &&
    stage === "fetch"
  )
    return {
      code: "REPOSITORY_NOT_FOUND",
      message:
        "Репозиторий недоступен. Проверьте BITBUCKET_URL, ключ проекта, slug и права чтения.",
    };
  if (
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    /could not resolve (?:host|proxy)|name or service not known|unable to resolve host/i.test(
      text,
    )
  )
    return {
      code: "DNS",
      message:
        "Не удалось разрешить адрес Bitbucket или прокси. Проверьте DNS, URL и VPN в окружении приложения.",
    };
  if (/redirect|redirection|\b30[1278]\b/i.test(text))
    return {
      code: "REDIRECT",
      message:
        "Bitbucket перенаправляет Git-запрос. Проверьте базовый URL, context path и настройки SSO/прокси.",
    };
  if (
    /unknown option|unrecognized (?:argument|option)|unsupported option/i.test(
      text,
    )
  )
    return {
      code: "GIT_VERSION",
      message:
        "Версия Git не поддерживает нужные параметры. Обновите Git до 2.40+ в окружении приложения.",
    };
  if (
    /failed to connect|connection refused|network.*unreachable|could not connect|connection reset/i.test(
      text,
    )
  )
    return {
      code: "CONNECTION",
      message:
        "Не удалось соединиться с Bitbucket или прокси. Проверьте адрес, порт, VPN и сетевой доступ процесса Git.",
    };
  return {
    code: "GIT_FAILED",
    message: `Не удалось выполнить этап «${gitStageName[stage]}». Причина записана в серверном логе bitbucket.sync.failed.`,
  };
}
