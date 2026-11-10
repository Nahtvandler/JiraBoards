import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { loadConfig, jqlFingerprint } from "../server/config.ts";
import { fetchJira } from "../server/jira.ts";
import { jiraLogger } from "../server/diagnostics.ts";
import { Store } from "../server/store.ts";
import { SyncService } from "../server/sync.ts";
import { createApp } from "../server/app.ts";
import type { SyncProgress, Issue } from "../shared/model.ts";
const config = () =>
  loadConfig({
    DATA_MODE: "jira",
    JIRA_TYPE: "datacenter",
    JIRA_URL: "https://jira.fixture.invalid",
    JIRA_TOKEN: "private-fixture-token",
    JIRA_JQL: "project = BROAD",
    LOG_LEVEL: "silent",
    SYNC_INTERVAL_MINUTES: "0",
  });
const raw = (id: string, key = `APP-${id}`) => ({
  id,
  key,
  fields: {
    summary: key,
    project: { key: "APP" },
    issuetype: { name: "Task" },
    labels: ["FD_SDD"],
    created: "2026-04-01T10:00:00Z",
    resolutiondate: "2026-04-10T10:00:00Z",
    status: { name: "Done" },
  },
});
const fixtureIssue = (key: string): Issue => ({
  id: key,
  key,
  summary: key,
  project: "APP",
  type: "Task",
  labels: [],
  team: "A",
  assignee: "Anna",
  created: "2026-04-01T10:00:00Z",
  resolved: null,
  status: "Open",
  url: "https://jira.fixture.invalid/browse/" + key,
});

test("Data Center keeps exact saved JQL on every page and reports capped page size and total", async () => {
  const c = config();
  c.JIRA_JQL = "project = FILTERED AND status = Done ORDER BY key ASC";
  const payloads: Record<string, unknown>[] = [],
    progress: SyncProgress[] = [];
  const events: { event: string; fields: Record<string, unknown> }[] = [];
  const logger = jiraLogger(
    { ...c, LOG_LEVEL: "debug" },
    {},
    (_level, event, fields) => events.push({ event, fields }),
  );
  const result = await fetchJira(
    c,
    (async (_url, init) => {
      const payload = JSON.parse(init!.body as string);
      payloads.push(payload);
      const ids = ["1", "2", "3", "4", "5"].slice(
        payload.startAt,
        payload.startAt + 2,
      );
      return Response.json({
        total: 5,
        startAt: payload.startAt,
        maxResults: 2,
        issues: ids.map((id) => raw(id)),
      });
    }) as typeof fetch,
    { logger, onProgress: (p) => progress.push(p) },
  );
  assert.equal(result.length, 5);
  assert.deepEqual(
    payloads.map((p) => p.startAt),
    [0, 2, 4],
  );
  assert.ok(
    payloads.every(
      (p) =>
        p.jql === c.JIRA_JQL &&
        p.maxResults === 100 &&
        p.validateQuery === true,
    ),
  );
  assert.deepEqual(
    progress.map((p) => [p.page, p.loadedIssues, p.total, p.newIssues]),
    [
      [1, 2, 5, 2],
      [2, 4, 5, 2],
      [3, 5, 5, 1],
    ],
  );
  assert.equal(
    events.filter((e) => e.event === "jira.page_loaded")[0].fields.total,
    5,
  );
  assert.ok(!("jql" in events.find((e) => e.event === "jira.query")!.fields));
  const queryEvents: Record<string, unknown>[] = [];
  await fetchJira(
    { ...c, LOG_LEVEL: "debug", JIRA_LOG_JQL: true },
    (async () =>
      Response.json({ total: 0, startAt: 0, issues: [] })) as typeof fetch,
    {
      logger: jiraLogger(
        { ...c, LOG_LEVEL: "debug" },
        {},
        (_level, event, fields) => {
          if (event === "jira.query") queryEvents.push(fields);
        },
      ),
    },
  );
  assert.equal(queryEvents[0].jql, c.JIRA_JQL);
  assert.equal(queryEvents[0].queryHash, jqlFingerprint(c.JIRA_JQL));
});

test("Data Center detects a server returning the wrong startAt and stops on the second page", async () => {
  let calls = 0;
  await assert.rejects(
    fetchJira(config(), (async () => {
      calls++;
      return Response.json({
        total: 500,
        startAt: 0,
        issues: [raw("1"), raw("2")],
      });
    }) as typeof fetch),
    /startAt=0 вместо 2/,
  );
  assert.equal(calls, 2);
});

test("repeated task pages are detected even if the server omits its response offset", async () => {
  let calls = 0;
  await assert.rejects(
    fetchJira(config(), (async () => {
      calls++;
      return Response.json({ total: 500, issues: [raw("1"), raw("2")] });
    }) as typeof fetch),
    /повторяет.*страницу/,
  );
  assert.equal(calls, 2);
});

test("aborting a Jira scan stops before the next page and does not retry", async () => {
  const abort = new AbortController();
  let calls = 0;
  const waits: number[] = [];
  await assert.rejects(
    fetchJira(
      config(),
      (async () => {
        calls++;
        return Response.json({ total: 1000, startAt: 0, issues: [raw("1")] });
      }) as typeof fetch,
      {
        signal: abort.signal,
        onProgress: () => abort.abort(),
        wait: async (ms) => {
          waits.push(ms);
        },
      },
    ),
    { name: "AbortError" },
  );
  assert.equal(calls, 1);
  assert.deepEqual(waits, []);
});

test("saving a narrower dashboard JQL aborts an old scan and sends exactly the new JQL to Jira", async (t) => {
  const c = config(),
    store = new Store(":memory:", c.sourceDefaults),
    sync = new SyncService(store, c);
  const d = store.dashboards()[0],
    newJql = "project = NARROW AND key = NARROW-1";
  const realFetch = globalThis.fetch;
  const sent: { jql: string; startAt: number }[] = [];
  let secondPage!: () => void,
    aborted = false;
  const waiting = new Promise<void>((resolve) => {
    secondPage = resolve;
  });
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string);
      sent.push(body);
      if (body.jql === newJql)
        return Response.json({
          total: 1,
          startAt: 0,
          issues: [raw("narrow", "NARROW-1")],
        });
      if (body.startAt === 0)
        return Response.json({
          total: 23000,
          startAt: 0,
          issues: [raw("1"), raw("2")],
        });
      secondPage();
      return new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(init!.signal!.reason);
          },
          { once: true },
        );
      });
    },
  );
  const server = createApp(store, c, sync).listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const old = sync.run(d.id);
  try {
    await waiting;
    const current = await (
      await realFetch(`${base}/status?dashboardId=${d.id}`)
    ).json();
    assert.equal(current.progress.total, 23000);
    assert.equal(current.progress.loadedIssues, 2);
    assert.equal(current.queryHash, jqlFingerprint("project = BROAD"));
    const saved = await realFetch(`${base}/dashboards/${d.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...d, source: { ...d.source, jql: newJql } }),
    });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).source.jql, newJql);
    await old;
    for (let i = 0; i < 20 && sync.status(d.id).running; i++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(aborted, true);
    assert.deepEqual(
      sent.map((p) => p.jql),
      ["project = BROAD", "project = BROAD", newJql],
    );
    assert.equal(sync.status(d.id).error, null);
    assert.equal(sync.status(d.id).progress, null);
    assert.equal(sync.status(d.id).queryHash, jqlFingerprint(newJql));
    assert.deepEqual(
      sync.issues(d.id).map((i) => i.key),
      ["NARROW-1"],
    );
    assert.equal(
      store.state(c.source).lastSuccess,
      null,
      "aborted partial scan must never commit",
    );
  } finally {
    await sync.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test("a query still used by another dashboard is allowed to finish without replacing the edited dashboard", async () => {
  const c = config(),
    store = new Store(":memory:", c.sourceDefaults);
  const a = store.dashboards()[0],
    b = store.saveDashboard({ ...a, name: "Other dashboard" });
  let release!: (data: Issue[]) => void, oldSignal: AbortSignal | undefined;
  const pending = new Promise<Issue[]>((resolve) => {
    release = resolve;
  });
  const sync = new SyncService(store, c, async (query, signal) => {
    if (query.JIRA_JQL === "project = BROAD") {
      oldSignal = signal;
      return pending;
    }
    return [fixtureIssue("NARROW-1")];
  });
  const old = sync.run(a.id);
  await Promise.resolve();
  try {
    store.saveDashboard(
      { ...a, source: { ...a.source, jql: "project = NARROW" } },
      a.id,
    );
    await sync.run(a.id);
    assert.equal(oldSignal!.aborted, false);
    release([fixtureIssue("BROAD-1")]);
    await old;
    assert.equal(sync.issues(a.id)[0].key, "NARROW-1");
    assert.equal(sync.issues(b.id)[0].key, "BROAD-1");
  } finally {
    release([]);
    await sync.stop();
    store.close();
  }
});

test("search request logs include the sent JSON body when enabled and redact Cloud pagination tokens", async () => {
  for (const jiraType of ["datacenter", "cloud"] as const) {
    const c = {
      ...config(),
      JIRA_TYPE: jiraType,
      JIRA_LOG_JQL: true,
      LOG_LEVEL: "debug" as const,
    };
    const sent: Record<string, unknown>[] = [],
      requests: Record<string, unknown>[] = [];
    const nextToken = "private-pagination-token";
    const logger = jiraLogger(c, {}, (_level, event, fields) => {
      if (event === "jira.request") requests.push(fields);
    });
    await fetchJira(
      c,
      (async (_url, init) => {
        const body = JSON.parse(init!.body as string);
        sent.push(body);
        return Response.json(
          jiraType === "datacenter"
            ? {
                total: 2,
                startAt: sent.length - 1,
                issues: [raw(String(sent.length))],
              }
            : sent.length === 1
              ? { isLast: false, nextPageToken: nextToken, issues: [raw("1")] }
              : { isLast: true, issues: [raw("2")] },
        );
      }) as typeof fetch,
      { logger },
    );
    assert.equal(requests.length, 2);
    for (const [index, request] of requests.entries()) {
      assert.equal(request.method, "POST");
      assert.equal(
        request.url,
        c.JIRA_URL +
          (jiraType === "datacenter"
            ? "/rest/api/2/search"
            : "/rest/api/3/search/jql"),
      );
      const expected = {
        ...sent[index],
        ...(sent[index].nextPageToken ? { nextPageToken: "[redacted]" } : {}),
      };
      assert.deepEqual(request.body, expected);
      assert.ok(!("headers" in request));
    }
    assert.ok(!JSON.stringify(requests).includes(c.JIRA_TOKEN));
    assert.ok(!JSON.stringify(requests).includes(nextToken));
    const hidden: Record<string, unknown>[] = [];
    await fetchJira(
      { ...c, JIRA_LOG_JQL: false },
      (async () =>
        Response.json(
          jiraType === "datacenter"
            ? { total: 0, issues: [] }
            : { isLast: true, issues: [] },
        )) as typeof fetch,
      {
        logger: jiraLogger(c, {}, (_level, event, fields) => {
          if (event === "jira.request") hidden.push(fields);
        }),
      },
    );
    assert.ok(hidden.every((request) => !("body" in request)));
  }
});
