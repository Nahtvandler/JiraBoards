import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../server/config.ts";
import { bitbucketLogger, type LogSink } from "../server/diagnostics.ts";
import {
  GitCommandError,
  gitErrorDetails,
  gitFailure,
} from "../server/git-diagnostics.ts";
import { git } from "../server/git-analysis.ts";
import { GitSyncService } from "../server/git-sync.ts";
import { Store } from "../server/store.ts";
import { defaultDashboard } from "../shared/model.ts";
import { bitbucketSettingsSchema } from "../shared/git.ts";

const config = (level = "info") =>
  loadConfig({
    DATA_MODE: "jira",
    JIRA_URL: "https://jira.example",
    JIRA_TYPE: "datacenter",
    JIRA_TOKEN: "private-jira-token",
    BITBUCKET_TOKEN: "private/bitbucket+token",
    LOG_LEVEL: level,
  });
const commandError = (stderr: string, code: string | number = 128) =>
  new GitCommandError("fetch", { code, stderr });

test("Git failures distinguish executable, TLS, auth, permissions, DNS, redirects, timeout and old Git", () => {
  const cases: [unknown, string][] = [
    [commandError("", "ENOENT"), "GIT_NOT_FOUND"],
    [
      new GitCommandError("rev-list", {
        code: 129,
        stderr: "usage: git rev-list [<options>] <commit>... [--] [<path>...]",
      }),
      "GIT_ARGUMENTS",
    ],
    [
      commandError(
        "cannot lock ref: Unable to create 'C:/long/path/ref.lock': Filename too long",
      ),
      "PATH_TOO_LONG",
    ],
    [
      Object.assign(new Error("mkdir failed"), { code: "ENAMETOOLONG" }),
      "PATH_TOO_LONG",
    ],
    [commandError("The filename or extension is too long"), "PATH_TOO_LONG"],
    [
      commandError(
        "SSL certificate problem: unable to get local issuer certificate",
      ),
      "TLS",
    ],
    [commandError("fatal: HTTP 401 Unauthorized"), "AUTHENTICATION"],
    [
      commandError(
        "could not read Username for https://example: terminal prompts disabled",
      ),
      "AUTHENTICATION",
    ],
    [commandError("The requested URL returned error: 403"), "ACCESS_DENIED"],
    [commandError("fatal: repository not found (404)"), "REPOSITORY_NOT_FOUND"],
    [commandError("Could not resolve proxy: proxy.example"), "DNS"],
    [
      commandError("fatal: Failed to connect to example port 443"),
      "CONNECTION",
    ],
    [commandError("fatal: redirect to https://login.example"), "REDIRECT"],
    [commandError("fatal: unknown option: since-as-filter"), "GIT_VERSION"],
    [
      new GitCommandError("log", { killed: true, signal: "SIGTERM" }),
      "TIMEOUT",
    ],
    [commandError("", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"), "OUTPUT_LIMIT"],
    [
      Object.assign(new Error("mkdir failed"), { code: "EACCES" }),
      "PERMISSION",
    ],
    [new Error("Не найдена базовая ветка main"), "BASE_BRANCH"],
    [
      new Error("Задайте BITBUCKET_URL и BITBUCKET_TOKEN на сервере."),
      "CONFIGURATION",
    ],
    [new Error("sensitive unexpected message"), "GIT_FAILED"],
  ];
  for (const [error, expected] of cases)
    assert.equal(gitFailure(error, "fetch").code, expected);
  assert.match(
    gitFailure(commandError("", "ENOENT"), "init").message,
    /PATH.*Node.js/,
  );
  assert.match(
    gitFailure(commandError("SSL certificate problem"), "fetch").message,
    /GIT_SSL_CAINFO/,
  );
  assert.ok(
    !gitFailure(
      new Error("sensitive unexpected message"),
      "analysis",
    ).message.includes("sensitive"),
  );
});

test("Bitbucket diagnostics redact all credentials and exclude command stdout and argv", () => {
  const records: unknown[] = [],
    c = config("debug");
  const logger = bitbucketLogger(
    c,
    { syncId: "test-id" },
    (level, event, fields) => records.push({ level, event, fields }),
  );
  const error = new GitCommandError(
    "fetch",
    {
      code: 128,
      message: "Command failed with private-command-output",
      stdout: "private-source-file",
      cmd: "git private-command-arguments",
      stderr: `fatal: HTTP 401; Bearer ${c.BITBUCKET_TOKEN}; ${encodeURIComponent(c.BITBUCKET_TOKEN)}; ${c.JIRA_TOKEN}; https://proxy-user:proxy-pass@proxy.example; https://example/?access_token=query-secret`,
    },
    [
      "--first-parent",
      "--format=private-format-value",
      "refs/heads/private-ref",
      "https://private-host/scm/private-path",
      "private-positional-value",
    ],
  );
  logger.error("bitbucket.sync.failed", gitErrorDetails(error));
  const output = JSON.stringify(records);
  for (const secret of [
    c.BITBUCKET_TOKEN,
    encodeURIComponent(c.BITBUCKET_TOKEN),
    c.JIRA_TOKEN,
    "private-command-output",
    "private-source-file",
    "private-command-arguments",
    "proxy-user",
    "proxy-pass",
    "query-secret",
    "private-format-value",
    "private-ref",
    "private-host",
    "private-path",
    "private-positional-value",
  ])
    assert.ok(!output.includes(secret), secret);
  assert.match(output, /401/);
  assert.match(output, /redacted/);
  assert.match(output, /stderr/);
  assert.match(output, /--first-parent/);
  assert.match(output, /--format/);
});

test("Git command failure preserves ENOENT and debug command lifecycle without recording stdout", async () => {
  const records: { event: string; fields: Record<string, unknown> }[] = [];
  const logger = bitbucketLogger(config("debug"), {}, (_level, event, fields) =>
    records.push({ event, fields }),
  );
  await assert.rejects(
    git(
      tmpdir(),
      ["--version"],
      undefined,
      { ...process.env, PATH: "/missing-git-executable" },
      logger,
    ),
    (error: unknown) => {
      assert.ok(error instanceof GitCommandError);
      assert.equal(error.code, "ENOENT");
      return true;
    },
  );
  const version = await git(
    tmpdir(),
    ["--version"],
    undefined,
    process.env,
    logger,
  );
  assert.match(version, /git version/);
  assert.ok(records.some((r) => r.event === "bitbucket.git.started"));
  assert.ok(records.some((r) => r.event === "bitbucket.git.completed"));
  assert.ok(!JSON.stringify(records).includes(version.trim()));
});

test("a real rejected Git HTTP fetch logs its stage and stderr at info level and gives UI a matching diagnostic ID", async () => {
  const root = mkdtempSync(join(tmpdir(), "bitbucket-diagnostics-"));
  const store = new Store(":memory:");
  const records: {
    level: string;
    event: string;
    fields: Record<string, unknown>;
  }[] = [];
  const sink: LogSink = (level, event, fields) =>
    records.push({ level, event, fields });
  const server = createServer((_req, res) => res.writeHead(401).end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const c = {
    ...config(),
    BITBUCKET_URL: `http://127.0.0.1:${port}`,
    BITBUCKET_MIRROR_PATH: root,
  };
  const settings = bitbucketSettingsSchema.parse({
    repositories: [{ project: "PROJ", slug: "app" }],
  });
  const d = store.saveDashboard({
    ...defaultDashboard(),
    source: { jql: "project=APP", categories: [], bitbucket: settings },
  });
  const service = new GitSyncService(store, c, undefined, sink);
  try {
    await service.run(d.id);
    const failure = records.find((r) => r.event === "bitbucket.sync.failed")!;
    assert.equal(failure.level, "error");
    assert.equal(failure.fields.stage, "fetch");
    assert.equal(failure.fields.command, "fetch");
    assert.equal(failure.fields.reasonCode, "AUTHENTICATION");
    assert.equal(failure.fields.code, 128);
    assert.ok(failure.fields.stderr);
    assert.equal(failure.fields.repository, "PROJ/app");
    assert.ok(records.some((r) => r.event === "bitbucket.sync.started"));
    assert.ok(records.some((r) => r.event === "bitbucket.fetch.started"));
    assert.ok(!records.some((r) => r.event === "bitbucket.git.started"));
    assert.ok(!records.some((r) => r.event === "bitbucket.sync.completed"));
    const status = service.status(settings)!;
    assert.ok(status.pending);
    assert.match(status.error!, /AUTHENTICATION/);
    assert.ok(status.error!.includes(failure.fields.syncId as string));
    assert.ok(!JSON.stringify(records).includes(c.BITBUCKET_TOKEN));
    assert.ok(!status.error!.includes(c.BITBUCKET_TOKEN));
    assert.ok(!status.error!.includes(failure.fields.stderr as string));
  } finally {
    await service.stop();
    store.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("Git cancellation is logged as cancelled and leaves no failed snapshot", async () => {
  const store = new Store(":memory:"),
    records: { event: string }[] = [];
  const settings = bitbucketSettingsSchema.parse({
    repositories: [{ project: "PROJ", slug: "app" }],
  });
  const d = store.saveDashboard({
    ...defaultDashboard(),
    source: { jql: "project=APP", categories: [], bitbucket: settings },
  });
  let begin!: () => void;
  const begun = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const service = new GitSyncService(
    store,
    config(),
    async (_repo, _months, signal) => {
      begin();
      await new Promise<void>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      );
      return [];
    },
    (_level, event) => records.push({ event }),
  );
  try {
    const pending = service.run(d.id);
    await begun;
    await service.stop();
    await pending;
    assert.ok(records.some((r) => r.event === "bitbucket.sync.cancelled"));
    assert.ok(!records.some((r) => r.event === "bitbucket.sync.failed"));
    assert.equal(service.status(settings)!.error, null);
  } finally {
    store.close();
  }
});
