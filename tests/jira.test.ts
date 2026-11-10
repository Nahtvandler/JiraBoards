import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchJira, normalizeIssue } from "../server/jira.ts";
import { loadConfig } from "../server/config.ts";
const raw = (id: string) => ({
  id,
  key: `APP-${id}`,
  fields: {
    summary: "Задача",
    project: { key: "APP" },
    issuetype: { name: "Task" },
    labels: ["ai-pdlc"],
    assignee: null,
    created: "2026-01-01T12:00:00.000+0300",
    resolutiondate: null,
    status: { name: "Open" },
  },
});
const config = loadConfig({
  DATA_MODE: "jira",
  JIRA_TYPE: "cloud",
  JIRA_URL: "https://test.atlassian.net",
  JIRA_EMAIL: "test@example.com",
  JIRA_TOKEN: "test",
  JIRA_PROJECT_TEAMS: '{"APP":"Продукт"}',
});
test("Cloud enhanced search traverses token pages and updates duplicate ID", async () => {
  const bodies: Record<string, unknown>[] = [];
  const urls: string[] = [];
  const fetcher = (async (url, init) => {
    urls.push(String(url));
    bodies.push(JSON.parse(init!.body as string));
    return Response.json(
      bodies.length === 1
        ? { issues: [raw("1")], nextPageToken: "page2", isLast: false }
        : {
            issues: [
              {
                ...raw("1"),
                fields: { ...raw("1").fields, summary: "Изменено" },
              },
              raw("2"),
            ],
            isLast: true,
          },
    );
  }) as typeof fetch;
  const data = await fetchJira(config, fetcher);
  assert.equal(data.length, 2);
  assert.equal(data[0].summary, "Изменено");
  assert.equal(bodies[1].nextPageToken, "page2");
  assert.equal(urls[0], "https://test.atlassian.net/rest/api/3/search/jql");
  assert.equal(data[0].team, "Продукт");
  assert.equal(data[0].assignee, "Без исполнителя");
  assert.equal(data[0].created, "2026-01-01T09:00:00.000Z");
});
test("Data Center traverses startAt/total pages", async () => {
  const offsets: number[] = [];
  const fetcher = (async (_url, init) => {
    offsets.push(JSON.parse(init!.body as string).startAt);
    assert.match(new Headers(init?.headers).get("Authorization")!, /^Bearer /);
    return Response.json({ issues: [raw(String(offsets.length))], total: 3 });
  }) as typeof fetch;
  assert.equal(
    (await fetchJira({ ...config, JIRA_TYPE: "datacenter" }, fetcher)).length,
    3,
  );
  assert.deepEqual(offsets, [0, 1, 2]);
});
test("pagination errors and authentication failures reject incomplete snapshots", async () => {
  await assert.rejects(
    fetchJira(config, (async () =>
      Response.json({ issues: [raw("1")], isLast: false })) as typeof fetch),
    /токен/,
  );
  await assert.rejects(
    fetchJira(
      config,
      (async () =>
        new Response("secret body should not be exposed", {
          status: 401,
        })) as typeof fetch,
    ),
    /HTTP 401/,
  );
  await assert.rejects(
    fetchJira({ ...config, JIRA_TYPE: "datacenter" }, (async () =>
      Response.json({ issues: [], total: 2 })) as typeof fetch),
    /пустую страницу/,
  );
});
test("429 retry uses Retry-After and completes", async () => {
  let calls = 0;
  const data = await fetchJira(config, (async () =>
    ++calls === 1
      ? new Response("", { status: 429, headers: { "Retry-After": "0" } })
      : Response.json({ issues: [raw("1")], isLast: true })) as typeof fetch);
  assert.equal(calls, 2);
  assert.equal(data.length, 1);
});
test("custom team field takes priority and empty field falls back to project map", () => {
  const c = { ...config, JIRA_TEAM_FIELD: "customfield_10001" };
  assert.equal(
    normalizeIssue(
      {
        ...raw("1"),
        fields: {
          ...raw("1").fields,
          customfield_10001: { value: "Платформа" },
        },
      },
      c,
    ).team,
    "Платформа",
  );
  assert.equal(normalizeIssue(raw("1"), c).team, "Продукт");
  assert.equal(
    normalizeIssue(raw("1"), { ...c, projectTeams: {} }).team,
    "Без команды",
  );
});
