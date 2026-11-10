import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createLogger,
  jiraLogger,
  connectionFailure,
  errorDetails,
  type LogSink,
} from "../server/diagnostics.ts";
import { loadConfig } from "../server/config.ts";
import { fetchJira } from "../server/jira.ts";
import { Store } from "../server/store.ts";
import { SyncService } from "../server/sync.ts";
const config = loadConfig({
  DATA_MODE: "jira",
  JIRA_TYPE: "datacenter",
  JIRA_URL: "https://jira.example.com/jira",
  JIRA_TOKEN: "private-test-token-123",
  JIRA_EMAIL: "private@example.com",
  LOG_LEVEL: "debug",
});
const coded = (code: string, message = code) =>
  Object.assign(new Error(message), { code });
function capture() {
  const records: {
    level: string;
    event: string;
    fields: Record<string, unknown>;
  }[] = [];
  const sink: LogSink = (level, event, fields) =>
    records.push({ level, event, fields });
  return {
    records,
    sink,
    logger: jiraLogger(config, { syncId: "test-sync" }, sink),
  };
}

test("network diagnostics distinguish DNS, certificate, timeout, proxy/network reset and redirect errors", () => {
  assert.match(
    connectionFailure(
      new TypeError("fetch failed", { cause: coded("ENOTFOUND") }),
    ),
    /DNS.*ENOTFOUND/,
  );
  assert.match(
    connectionFailure(coded("SELF_SIGNED_CERT_IN_CHAIN")),
    /NODE_EXTRA_CA_CERTS/,
  );
  assert.match(connectionFailure(coded("CERT_HAS_EXPIRED")), /истёк/);
  assert.match(
    connectionFailure(coded("ERR_TLS_CERT_ALTNAME_INVALID")),
    /имя сервера/,
  );
  assert.match(
    connectionFailure(new DOMException("request timed out", "TimeoutError")),
    /таймаут/,
  );
  assert.match(
    connectionFailure(coded("ECONNREFUSED")),
    /отклонил.*ECONNREFUSED/,
  );
  assert.match(connectionFailure(coded("ENETUNREACH")), /маршрута/);
  assert.match(connectionFailure(coded("ECONNRESET")), /разорвано/);
  assert.match(
    connectionFailure(
      new TypeError("fetch failed", {
        cause: new Error("unexpected redirect"),
      }),
    ),
    /SSO/,
  );
  const aggregate = new TypeError("fetch failed", {
    cause: new AggregateError([coded("ECONNREFUSED"), coded("ETIMEDOUT")]),
  });
  const details = JSON.stringify(errorDetails(aggregate));
  assert.match(details, /ECONNREFUSED/);
  assert.match(details, /ETIMEDOUT/);
});

test("logs redact token, Basic auth, sensitive fields and proxy userinfo throughout nested causes", () => {
  const { logger, records } = capture();
  const basic = Buffer.from(
    `${config.JIRA_EMAIL}:${config.JIRA_TOKEN}`,
  ).toString("base64");
  logger.error("test", {
    authorization: "Bearer custom-secret",
    proxyAuthorization: "Basic proxy-secret",
    cookie: "session-value",
    nested: {
      message: `Bearer ${config.JIRA_TOKEN}; Basic ${basic}; ${config.JIRA_EMAIL}; http://proxy-user:proxy-password@proxy:8080`,
      cause: {
        password: "password-value",
        message: `url https://x.test/?access_token=other-secret&x=1`,
      },
    },
  });
  const output = JSON.stringify(records);
  for (const secret of [
    config.JIRA_TOKEN,
    config.JIRA_EMAIL,
    basic,
    "custom-secret",
    "proxy-secret",
    "session-value",
    "proxy-user",
    "proxy-password",
    "password-value",
    "other-secret",
  ])
    assert.ok(!output.includes(secret), secret);
  assert.match(output, /redacted/);
  const filtered: string[] = [];
  const warnOnly = createLogger("warn", [], {}, (_level, event) =>
    filtered.push(event),
  );
  warnOnly.info("hidden");
  warnOnly.debug("hidden");
  warnOnly.warn("visible");
  assert.deepEqual(filtered, ["visible"]);
});

test("Jira connection retries log each attempt with cause and expose actionable safe error text", async () => {
  const { logger, records } = capture();
  const waits: number[] = [];
  let calls = 0;
  const fetcher = (async () => {
    calls++;
    throw new TypeError("fetch failed", {
      cause: Object.assign(
        coded("EAI_AGAIN", `lookup failed ${config.JIRA_TOKEN}`),
        { hostname: "jira.example.com", syscall: "getaddrinfo" },
      ),
    });
  }) as typeof fetch;
  await assert.rejects(
    fetchJira(config, fetcher, {
      logger,
      wait: async (ms) => {
        waits.push(ms);
      },
    }),
    /DNS.*EAI_AGAIN/,
  );
  assert.equal(calls, 3);
  assert.deepEqual(waits, [500, 1000]);
  const failed = records.filter((r) => r.event === "jira.connection_failed");
  assert.equal(failed.length, 3);
  assert.deepEqual(
    failed.map((r) => r.fields.attempt),
    [1, 2, 3],
  );
  assert.equal(
    failed[0].fields.url,
    "https://jira.example.com/jira/rest/api/2/search",
  );
  assert.equal(failed[2].fields.retrying, false);
  assert.match(JSON.stringify(failed), /getaddrinfo/);
  assert.ok(!JSON.stringify(records).includes(config.JIRA_TOKEN));
});

test("HTTP diagnostics include status/request ID/login reason without dumping Jira response bodies", async () => {
  const { logger, records } = capture();
  await assert.rejects(
    fetchJira(
      config,
      (async () =>
        new Response("PRIVATE_RESPONSE_BODY", {
          status: 403,
          headers: {
            "x-arequestid": "jira-request-42",
            "x-seraph-loginreason": "AUTHENTICATION_DENIED",
          },
        })) as typeof fetch,
      { logger },
    ),
    /HTTP 403/,
  );
  const failed = records.find((r) => r.event === "jira.http_failed")!;
  assert.equal(failed.fields.requestId, "jira-request-42");
  assert.equal(failed.fields.loginReason, "AUTHENTICATION_DENIED");
  assert.ok(!JSON.stringify(records).includes("PRIVATE_RESPONSE_BODY"));
  await assert.rejects(
    fetchJira(
      config,
      (async () =>
        new Response("<html>PRIVATE_HTML_BODY</html>", {
          headers: { "Content-Type": "text/html" },
        })) as typeof fetch,
      { logger },
    ),
    /HTML.*SSO/,
  );
  assert.ok(!JSON.stringify(records).includes("PRIVATE_HTML_BODY"));
});

test("response body connection failures preserve transport cause instead of reporting invalid JSON", async () => {
  const { logger, records } = capture();
  const response = {
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => {
      throw new TypeError("terminated", { cause: coded("ECONNRESET") });
    },
  } as unknown as Response;
  await assert.rejects(
    fetchJira(config, (async () => response) as typeof fetch, { logger }),
    /разорвано.*ECONNRESET/,
  );
  assert.ok(records.some((r) => r.event === "jira.body_failed"));
});

test("sync logs start/failure with a shared sync ID and stores the detailed safe error in status", async (t) => {
  const lines: string[] = [];
  for (const method of ["info", "warn", "error", "debug"] as const)
    t.mock.method(console, method, (...args: unknown[]) => {
      lines.push(args.join(" "));
    });
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", {
      cause: coded("SELF_SIGNED_CERT_IN_CHAIN", config.JIRA_TOKEN),
    });
  });
  const store = new Store(":memory:", config.sourceDefaults);
  try {
    const result = await new SyncService(store, config).run();
    assert.match(
      result.error!,
      /NODE_EXTRA_CA_CERTS.*SELF_SIGNED_CERT_IN_CHAIN/,
    );
    assert.ok(lines.some((line) => line.includes("sync.started")));
    assert.ok(lines.some((line) => line.includes("sync.failed")));
    const records = lines.map((line) =>
      JSON.parse(line.slice(line.indexOf("{"))),
    );
    assert.equal(new Set(records.map((r) => r.syncId)).size, 1);
    assert.ok(!lines.join("\n").includes(config.JIRA_TOKEN));
  } finally {
    store.close();
  }
});

test("certificate, permanent DNS and redirect errors fail once without rapid retries", async () => {
  for (const error of [
    coded("SELF_SIGNED_CERT_IN_CHAIN"),
    coded("CERT_HAS_EXPIRED"),
    coded("ERR_TLS_CERT_ALTNAME_INVALID"),
    coded("ENOTFOUND"),
    new Error("unexpected redirect"),
  ]) {
    let calls = 0;
    const delays: number[] = [];
    const { logger, records } = capture();
    await assert.rejects(
      fetchJira(
        config,
        (async () => {
          calls++;
          throw new TypeError("fetch failed", { cause: error });
        }) as typeof fetch,
        {
          logger,
          wait: async (ms) => {
            delays.push(ms);
          },
        },
      ),
    );
    assert.equal(calls, 1);
    assert.deepEqual(delays, []);
    assert.equal(
      records.find((r) => r.event === "jira.connection_failed")!.fields
        .retrying,
      false,
    );
  }
});
