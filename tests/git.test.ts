import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { GitSyncService } from "../server/git-sync.ts";
import { CHECKPOINT_FILE } from "../server/git-checkpoints.ts";
import { createLogger } from "../server/diagnostics.ts";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  analyzeRepository,
  fingerprint,
  glob,
  issueKeys,
} from "../server/git-analysis.ts";
import {
  bitbucketSettingsSchema,
  gitRepositorySchema,
  type GitEvidence,
} from "../shared/git.ts";
import { loadConfig } from "../server/config.ts";
import { Store } from "../server/store.ts";
import { SyncService } from "../server/sync.ts";
import {
  defaultDashboard,
  defaultFilters,
  newWidget,
  sourceSettingsSchema,
  type Issue,
} from "../shared/model.ts";
import { reportWidget, drillIssues } from "../server/analytics.ts";
import { signalDataMessage } from "../shared/categories.ts";

const now = new Date("2026-11-12T12:00:00Z");
const repository = gitRepositorySchema.parse({ project: "PROJ", slug: "app" });
const category = {
  id: "openspec",
  name: "OpenSpec",
  field: "signals" as const,
  values: ["openspec"],
};
const issue: Issue = {
  id: "1",
  key: "APP-1",
  project: "APP",
  summary: "Task",
  type: "Task",
  team: "A",
  assignee: "B",
  labels: [],
  components: [],
  created: "2026-11-01T00:00:00Z",
  resolved: "2026-11-02T00:00:00Z",
  status: "Done",
  url: "https://jira.example/browse/APP-1",
};
const filters = {
  ...defaultFilters,
  preset: "custom" as const,
  from: "2026-11-01",
  to: "2026-11-12",
};
const settings = (slug = "app") =>
  bitbucketSettingsSchema.parse({ repositories: [{ project: "PROJ", slug }] });
const fixture = () => {
  const path = mkdtempSync(join(tmpdir(), "jira-git-"));
  const run = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: path,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2026-11-01T10:00:00Z",
        GIT_COMMITTER_DATE: "2026-11-01T10:00:00Z",
      },
    }).trim();
  const write = (name: string, value: string) => {
    const target = join(path, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, value);
  };
  const commit = (message: string, date = "2026-11-01T10:00:00Z") => {
    run("add", "-A");
    return execFileSync("git", ["commit", "-m", message], {
      cwd: path,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
  };
  run("init", "-b", "main");
  run("config", "user.name", "Test");
  run("config", "user.email", "test@example.invalid");
  write("README.md", "Repository\n");
  commit("Initial", "2025-01-01T00:00:00Z");
  return {
    path,
    run,
    write,
    commit,
    analyze: (months = 3) =>
      analyzeRepository(join(path, ".git"), repository, months, undefined, now),
    close: () => rmSync(path, { recursive: true, force: true }),
  };
};

test("Git patterns, key boundaries and configuration validation", () => {
  assert.deepEqual(issueKeys("feature/APP-12_and APP-2 APP-2 lowercase-3"), [
    "APP-12",
    "APP-2",
  ]);
  assert.deepEqual(issueKeys("feature/APP-12-title APP_2-9"), [
    "APP-12",
    "APP_2-9",
  ]);
  assert.ok(glob("**/templates/**", "openspec/templates/a.md"));
  assert.ok(glob("**/templates/**", "templates/a.md"));
  assert.ok(glob("feature/**", "feature/team/APP-1"));
  assert.ok(!glob("feature/*", "feature/team/APP-1"));
  assert.ok(
    !sourceSettingsSchema.safeParse({
      jql: "project=APP",
      categories: [],
      bitbucket: { months: 24, repositories: [] },
    }).success,
  );
  assert.ok(
    !gitRepositorySchema.safeParse({
      project: "P",
      slug: "a",
      baseBranch: "--all",
    }).success,
  );
  assert.ok(
    !bitbucketSettingsSchema.safeParse({
      repositories: [repository, repository],
    }).success,
  );
});

test("bare analysis links commit and branch keys without inheriting base branch work", async () => {
  const f = fixture();
  try {
    f.write(
      "openspec/changes/first/proposal.md",
      "# First\nAPP-1 requirement\n",
    );
    f.commit("APP-1 add proposal");
    f.run("switch", "-c", "feature/APP-2");
    f.write("openspec/changes/second/tasks.md", "- [ ] Add second feature\n");
    f.commit("APP-3 implement second");
    const evidence = await f.analyze();
    assert.deepEqual(
      new Set(evidence.map((e) => e.issueKey)),
      new Set(["APP-1", "APP-2", "APP-3"]),
    );
    assert.equal(
      evidence.find((e) => e.issueKey === "APP-2")!.path,
      "openspec/changes/second/tasks.md",
    );
    assert.equal(
      evidence.find((e) => e.issueKey === "APP-2")!.linkedBy,
      "branch",
    );
    assert.equal(
      evidence.find((e) => e.issueKey === "APP-3")!.linkedBy,
      "commit",
    );
    f.run("switch", "main");
    f.run("branch", "-D", "feature/APP-2");
    assert.deepEqual(
      (await f.analyze()).map((e) => e.issueKey),
      ["APP-1"],
    );
  } finally {
    f.close();
  }
});

test("archives survive renames; config and template edits do not qualify", async () => {
  const f = fixture();
  try {
    f.write(
      "openspec/changes/feature/proposal.md",
      "# Proposal\nA specific requirement\n",
    );
    f.commit("APP-1 add proposal");
    f.run(
      "mv",
      "openspec/changes/feature",
      "openspec/changes/archived-feature",
    );
    f.commit("Move preparation");
    mkdirSync(join(f.path, "openspec/changes/archive"));
    f.run(
      "mv",
      "openspec/changes/archived-feature",
      "openspec/changes/archive/2026-11-feature",
    );
    f.commit("Archive change");
    f.write("openspec/config.yaml", "schema: spec-driven\n");
    f.write("openspec/changes/templates/example.md", "Sample\n");
    f.write("AGENTS.md", "OpenSpec enabled\n");
    f.commit("APP-4 configure tooling");
    const evidence = await f.analyze();
    assert.deepEqual(
      evidence.map((e) => e.issueKey),
      ["APP-1"],
    );
    assert.equal(
      evidence[0].path,
      "openspec/changes/archive/2026-11-feature/proposal.md",
    );
  } finally {
    f.close();
  }
});

test("deletion, complete revert and force push remove current signals", async () => {
  const f = fixture();
  try {
    f.write(
      "openspec/specs/core/spec.md",
      "# Existing spec\nOriginal requirement\n",
    );
    f.commit("Existing spec", "2025-02-01T00:00:00Z");
    const base = f.run("rev-parse", "HEAD");
    f.write(
      "openspec/specs/core/spec.md",
      "# Existing spec\nUpdated requirement\n",
    );
    f.commit("APP-1 update spec");
    assert.equal((await f.analyze()).length, 1);
    f.run("revert", "--no-edit", "HEAD");
    assert.equal((await f.analyze()).length, 0);
    f.write("openspec/changes/new/tasks.md", "- [ ] New task\n");
    f.commit("APP-2 proposal");
    f.run("rm", "openspec/changes/new/tasks.md");
    f.commit("APP-2 delete proposal");
    assert.equal((await f.analyze()).length, 0);
    f.write("openspec/changes/new/tasks.md", "- [ ] Another task\n");
    f.commit("APP-3 proposal");
    assert.equal((await f.analyze()).length, 1);
    f.run("reset", "--hard", base);
    assert.equal((await f.analyze()).length, 0);
  } finally {
    f.close();
  }
});

test("date range uses committer date, extends to a year, and sees non-monotonic history", async () => {
  const f = fixture();
  try {
    f.write("openspec/changes/old/tasks.md", "Old task\n");
    f.commit("APP-1 old proposal", "2026-03-01T00:00:00Z");
    f.write("openspec/specs/new/spec.md", "New requirement\n");
    f.commit("APP-2 new spec", "2026-11-01T00:00:00Z");
    f.write("README.md", "Old clock\n");
    f.commit("Wrong clock", "2026-01-01T00:00:00Z");
    assert.deepEqual(
      (await f.analyze()).map((e) => e.issueKey),
      ["APP-2"],
    );
    assert.deepEqual(
      new Set((await f.analyze(12)).map((e) => e.issueKey)),
      new Set(["APP-1", "APP-2"]),
    );
  } finally {
    f.close();
  }
});

test("custom rules check current content and paths", async () => {
  const f = fixture();
  try {
    f.write("docs/specs/feature.md", "SPEC: a real requirement\n");
    f.commit("APP-1 add document");
    const custom = gitRepositorySchema.parse({
      ...repository,
      rules: [
        {
          id: "custom",
          include: ["docs/specs/**"],
          exclude: [],
          contains: "SPEC:",
        },
      ],
    });
    assert.equal(
      (
        await analyzeRepository(join(f.path, ".git"), custom, 3, undefined, now)
      )[0].signal,
      "custom",
    );
    f.write("docs/specs/feature.md", "Just notes\n");
    f.commit("Remove marker");
    assert.equal(
      (await analyzeRepository(join(f.path, ".git"), custom, 3, undefined, now))
        .length,
      0,
    );
  } finally {
    f.close();
  }
});

const config = () =>
  loadConfig({
    DATA_MODE: "jira",
    JIRA_URL: "https://jira.example",
    JIRA_TYPE: "datacenter",
    JIRA_TOKEN: "test",
    LOG_LEVEL: "silent",
  });
const proof = (signal = "openspec"): GitEvidence => ({
  issueKey: "APP-1",
  signal,
  repository: "PROJ/app",
  branch: "feature/APP-1",
  commit: "a".repeat(40),
  path: "openspec/changes/task/tasks.md",
  linkedBy: "branch",
  ruleVersion: "v1",
});

test("Git snapshots are independent of Jira and dashboard selections; versions refresh reports", async () => {
  const store = new Store(":memory:");
  let calls = 0,
    jiraCalls = 0,
    fail = false,
    entries = [proof()];
  const sync = new SyncService(
    store,
    config(),
    async () => {
      jiraCalls++;
      return [issue];
    },
    async (repo) => {
      calls++;
      if (fail) throw new Error("credential should never appear: secret");
      return repo.slug === "app" ? entries : [];
    },
  );
  try {
    const d = store.saveDashboard({
      ...defaultDashboard(),
      source: {
        jql: "project=APP",
        categories: [category],
        bitbucket: settings(),
      },
    });
    const other = store.saveDashboard({
      ...d,
      name: "Other",
      source: { ...d.source, bitbucket: settings("other") },
    });
    assert.ok(sync.status(d.id).git!.pending);
    await Promise.all([sync.gitSync.run(d.id), sync.gitSync.run(d.id)]);
    assert.equal(calls, 1);
    assert.equal(jiraCalls, 0);
    await sync.run(d.id);
    await sync.run(other.id);
    assert.deepEqual(sync.issues(d.id)[0].signals, ["openspec"]);
    assert.deepEqual(sync.issues(other.id)[0].signals, []);
    assert.deepEqual(
      store.issues(sync.configuration(d.id).source)[0].labels,
      [],
    );
    assert.equal(
      store.issues(sync.configuration(d.id).source)[0].signals,
      undefined,
    );
    const version = sync.status(d.id).dataVersion;
    entries = [];
    await sync.gitSync.run(d.id);
    assert.notEqual(sync.status(d.id).dataVersion, version);
    assert.deepEqual(sync.issues(d.id)[0].signals, []);
    entries = [proof()];
    await sync.gitSync.run(d.id);
    fail = true;
    await sync.gitSync.run(d.id);
    assert.deepEqual(sync.issues(d.id)[0].signals, ["openspec"]);
    assert.ok(sync.status(d.id).git!.error);
    assert.ok(!sync.status(d.id).git!.error!.includes("secret"));
    store.saveDashboard(
      { ...d, source: { ...d.source, bitbucket: settings("unavailable") } },
      d.id,
    );
    sync.cancelUnused();
    assert.equal(sync.issues(d.id)[0].signals, undefined);
    assert.ok(sync.status(d.id).git!.pending);
  } finally {
    await sync.stop();
    store.close();
  }
});

test("unknown Git data is unavailable, known empty is zero, and union/drill agree", () => {
  const widget = { ...newWidget("kpi", "git"), categoryIds: [category.id] };
  const unknown = reportWidget([issue], filters, widget, "UTC", [category]);
  assert.equal(unknown.unavailableReason, signalDataMessage);
  assert.throws(
    () =>
      drillIssues(
        [issue],
        filters,
        widget,
        { kind: "closed", matchedOnly: true },
        "UTC",
        [category],
      ),
    /Анализ Git/,
  );
  const knownEmpty = reportWidget(
    [{ ...issue, signals: [] }],
    filters,
    widget,
    "UTC",
    [category],
  );
  assert.equal(knownEmpty.counts.coverage, 0);
  const data = [{ ...issue, signals: ["openspec"], labels: ["FD_SDD"] }];
  const categories = [
    category,
    { id: "sdd", name: "SDD", field: "labels" as const, values: ["FD_SDD"] },
  ];
  const union = reportWidget(
    data,
    filters,
    { ...widget, categoryIds: null },
    "UTC",
    categories,
  );
  assert.equal(union.counts.matched, 1);
  assert.equal(union.counts.coverage, 100);
  assert.equal(
    drillIssues(
      data,
      filters,
      widget,
      { kind: "closed", matchedOnly: true },
      "UTC",
      categories,
    ).length,
    1,
  );
});

test("Bitbucket transport fetches bare heads with Bearer auth, prunes deleted branches and keeps secrets server-only", async () => {
  const f = fixture(),
    root = mkdtempSync(join(tmpdir(), "jira-bitbucket-http-"));
  const remote = join(root, "scm/PROJ/app.git"),
    mirrorPath = join(root, "mirrors");
  const store = new Store(":memory:");
  const observed: string[] = [];
  const server = createServer(async (req, res) => {
    try {
      observed.push(req.headers.authorization ?? "");
      if (req.headers.authorization !== "Bearer local-test-token") {
        res.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const url = new URL(req.url!, "http://localhost");
      const output: Buffer = await new Promise((resolve, reject) => {
        const child = execFile(
          "git",
          ["http-backend"],
          {
            encoding: "buffer",
            maxBuffer: 16 * 1024 * 1024,
            env: {
              ...process.env,
              GIT_PROJECT_ROOT: root,
              GIT_HTTP_EXPORT_ALL: "1",
              PATH_INFO: url.pathname,
              QUERY_STRING: url.search.slice(1),
              REQUEST_METHOD: req.method,
              CONTENT_TYPE: req.headers["content-type"],
              HTTP_GIT_PROTOCOL: (req.headers["git-protocol"] as string) ?? "",
              REMOTE_USER: "test",
            },
          },
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        );
        child.stdin!.end(Buffer.concat(chunks));
      });
      const split = output.indexOf("\r\n\r\n");
      if (split < 0) throw new Error("Invalid CGI response");
      let status = 200;
      for (const line of output.subarray(0, split).toString().split("\r\n")) {
        const separator = line.indexOf(":");
        const name = line.slice(0, separator),
          value = line.slice(separator + 1).trim();
        if (name.toLowerCase() === "status")
          status = Number(value.split(" ")[0]);
        else res.setHeader(name, value);
      }
      res.writeHead(status).end(output.subarray(split + 4));
    } catch {
      res.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as { port: number };
  const source = {
    jql: "project=APP",
    categories: [category],
    bitbucket: settings(),
  };
  const d = store.saveDashboard({ ...defaultDashboard(), source });
  const service = new GitSyncService(
    store,
    loadConfig({
      DATA_MODE: "jira",
      JIRA_TYPE: "datacenter",
      JIRA_URL: "https://jira.example",
      JIRA_TOKEN: "jira-test",
      LOG_LEVEL: "silent",
      BITBUCKET_URL: `http://127.0.0.1:${address.port}`,
      BITBUCKET_TOKEN: "local-test-token",
      BITBUCKET_MIRROR_PATH: mirrorPath,
    }),
  );
  try {
    mkdirSync(dirname(remote), { recursive: true });
    execFileSync("git", ["clone", "--bare", f.path, remote], { stdio: "pipe" });
    f.run("remote", "add", "origin", remote);
    f.run("switch", "-c", "feature/APP-1");
    f.write("openspec/changes/new/tasks.md", "- [ ] A current task\n");
    f.commit("Add proposal", new Date().toISOString());
    f.run("push", "origin", "feature/APP-1");
    await service.run(d.id);
    assert.equal(service.status(source.bitbucket)!.error, null);
    assert.deepEqual(service.enrich([issue], source.bitbucket)[0].signals, [
      "openspec",
    ]);
    assert.ok(observed.length >= 2);
    assert.ok(observed.every((auth) => auth === "Bearer local-test-token"));
    const { readdirSync, readFileSync, existsSync } = await import("node:fs");
    const directories = readdirSync(mirrorPath);
    assert.equal(directories.length, 1);
    const bare = join(mirrorPath, directories[0]);
    assert.match(readFileSync(join(bare, "config"), "utf8"), /bare = true/);
    assert.ok(
      !readFileSync(join(bare, "config"), "utf8").includes("local-test-token"),
    );
    assert.ok(!existsSync(join(bare, "openspec")));
    f.run("push", "origin", "--delete", "feature/APP-1");
    // Each explicitly requested cycle fetches remote changes.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await service.run(d.id);
    assert.deepEqual(service.enrich([issue], source.bitbucket)[0].signals, []);
    assert.equal(service.status(source.bitbucket)!.error, null);
    store.deleteDashboard(d.id);
    service.cancelUnused();
    assert.equal(
      store.db.prepare("SELECT count(*) AS n FROM git_analysis").get()!.n,
      0,
    );
  } finally {
    await service.stop();
    store.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    f.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("branch links survive a merge and an upstream merge does not attribute inherited artifacts", async () => {
  const f = fixture();
  try {
    f.run("switch", "-c", "feature/APP-1");
    f.write("openspec/changes/own/tasks.md", "Own requirement\n");
    f.commit("Work without a task key");
    assert.deepEqual(
      (await f.analyze()).map((e) => e.issueKey),
      ["APP-1"],
    );
    f.run("switch", "main");
    f.write("openspec/changes/upstream/tasks.md", "Upstream requirement\n");
    f.commit("APP-2 upstream work");
    f.run("switch", "feature/APP-1");
    f.run("merge", "--no-edit", "main");
    const current = await f.analyze();
    assert.equal(
      current.find((e) => e.issueKey === "APP-1")!.path,
      "openspec/changes/own/tasks.md",
    );
    f.run("switch", "main");
    f.run("merge", "--ff-only", "feature/APP-1");
    assert.ok((await f.analyze()).some((e) => e.issueKey === "APP-1"));
  } finally {
    f.close();
  }
});

test("reverting an archive-only rename restores the original absence of a task signal", async () => {
  const f = fixture();
  try {
    f.write("openspec/changes/existing/tasks.md", "An existing task\n");
    f.commit("Existing artifact", "2025-02-01T00:00:00Z");
    mkdirSync(join(f.path, "openspec/changes/archive"));
    f.run(
      "mv",
      "openspec/changes/existing",
      "openspec/changes/archive/2026-existing",
    );
    f.commit("APP-1 archive");
    assert.equal((await f.analyze()).length, 1);
    f.run("revert", "--no-edit", "HEAD");
    assert.equal((await f.analyze()).length, 0);
  } finally {
    f.close();
  }
});

test("long mirror paths use one short checkpoint file instead of hash-nested ref locks", async () => {
  const f = fixture(),
    root = mkdtempSync(join(tmpdir(), "jira-long-path-"));
  try {
    f.run("switch", "-c", "feature/APP-1");
    f.write("openspec/changes/own/tasks.md", "Own task\n");
    f.commit("Add task");
    const mirrorName = fingerprint("test-remote") + ".git";
    const directory = join(
      root,
      "p".repeat(Math.max(1, 180 - root.length - mirrorName.length - 2)),
      mirrorName,
    );
    mkdirSync(dirname(directory), { recursive: true });
    execFileSync(
      "git",
      ["-c", "core.longpaths=true", "clone", "--bare", f.path, directory],
      { stdio: "pipe" },
    );
    const run = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "core.longpaths=true", "--git-dir", directory, ...args],
        { encoding: "utf8", stdio: "pipe" },
      ).trim();
    const oldLock = join(
      directory,
      "refs/jiraboards/bases",
      fingerprint("main"),
      fingerprint("feature/APP-1") + ".lock",
    );
    assert.ok(
      oldLock.length > 260,
      "regression must exceed the Windows legacy path limit",
    );
    assert.ok(join(directory, "config.lock").length < 260);
    const evidence = await analyzeRepository(
      directory,
      repository,
      3,
      undefined,
      now,
    );
    assert.deepEqual(
      evidence.map((e) => e.issueKey),
      ["APP-1"],
    );
    assert.equal(
      run("for-each-ref", "--format=%(refname)", "refs/jiraboards/"),
      "",
    );
    const saved = JSON.parse(
      readFileSync(join(directory, CHECKPOINT_FILE), "utf8"),
    );
    assert.match(saved.bases.main["feature/APP-1"], /^[a-f0-9]{40}$/);
    assert.ok(join(directory, CHECKPOINT_FILE + ".12345678.tmp").length < 260);
    assert.deepEqual(
      (await analyzeRepository(directory, repository, 3, undefined, now)).map(
        (e) => e.issueKey,
      ),
      ["APP-1"],
    );
  } finally {
    f.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy refs and config migrate in batches without losing merged task links", async () => {
  const f = fixture();
  try {
    const fork = f.run("rev-parse", "HEAD");
    const branch = "feature/APP-1";
    f.run("switch", "-c", branch);
    f.write("openspec/changes/own/tasks.md", "Own task\n");
    f.commit("Add task without a key");
    const legacy = `refs/jiraboards/bases/${fingerprint("main")}/${fingerprint(branch)}`;
    f.run("update-ref", legacy, fork);
    const key = `jiraboards-${fingerprint("main")}.base-${fingerprint(branch)}`;
    f.run("config", "--local", key, fork);
    // Another dashboard can use a different base branch in the same mirror.
    const other = `jiraboards-${fingerprint("release")}.base-${fingerprint(branch)}`;
    f.run("config", "--local", other, fork);
    f.run("switch", "main");
    f.run("merge", "--ff-only", branch);
    assert.deepEqual(
      (await f.analyze()).map((e) => e.issueKey),
      ["APP-1"],
    );
    assert.equal(
      f.run("for-each-ref", "--format=%(refname)", "refs/jiraboards/"),
      "",
    );
    const checkpoint = () =>
      JSON.parse(readFileSync(join(f.path, ".git", CHECKPOINT_FILE), "utf8"));
    assert.equal(checkpoint().bases.main[branch], fork);
    assert.throws(
      () => f.run("config", "--local", "--get", key),
      (error: unknown) => (error as { status: number }).status === 1,
    );
    assert.equal(f.run("config", "--local", "--get", other), fork);
    f.run("branch", "-D", branch);
    assert.equal((await f.analyze()).length, 0);
    assert.equal(checkpoint().bases.main[branch], undefined);
    assert.throws(
      () => f.run("config", "--local", "--get", key),
      (error: unknown) => (error as { status: number }).status === 1,
    );
    assert.equal(f.run("config", "--local", "--get", other), fork);
  } finally {
    f.close();
  }
});

test("first scan of an already merged branch recovers its own task commits", async () => {
  const f = fixture();
  try {
    f.write("openspec/specs/upstream/spec.md", "An upstream requirement\n");
    f.commit("APP-2 upstream spec");
    f.run("switch", "-c", "feature/APP-1");
    f.write("openspec/changes/own/tasks.md", "Own requirement\n");
    f.commit("Task work without a key");
    f.run("switch", "main");
    f.run("merge", "--no-ff", "-m", "Merge topic", "feature/APP-1");
    // No previous scan or saved checkpoint: exercise first-parent exclusion.
    const evidence = await f.analyze();
    assert.deepEqual(
      new Set(evidence.map((e) => e.issueKey)),
      new Set(["APP-1", "APP-2"]),
    );
    assert.equal(
      evidence.find((e) => e.issueKey === "APP-1")!.path,
      "openspec/changes/own/tasks.md",
    );
    assert.equal(
      evidence.find((e) => e.issueKey === "APP-1")!.linkedBy,
      "branch",
    );
    assert.deepEqual((await f.analyze()).map((e) => e.issueKey).sort(), [
      "APP-1",
      "APP-2",
    ]);
  } finally {
    f.close();
  }
});

test("first scan of a named branch at the base tip does not inherit other tasks", async () => {
  const f = fixture();
  try {
    f.write("openspec/specs/upstream/spec.md", "An upstream requirement\n");
    f.commit("APP-2 upstream spec");
    f.run("branch", "feature/APP-1");
    assert.deepEqual(
      (await f.analyze()).map((e) => e.issueKey),
      ["APP-2"],
    );
  } finally {
    f.close();
  }
});

test("hundreds of distinct branch tips share history, object reads and a checkpoint write", async () => {
  const f = fixture();
  try {
    f.write("openspec/specs/base/spec.md", "A shared upstream requirement\n");
    f.commit("APP-900 upstream spec");
    const base = f.run("rev-parse", "HEAD");
    let input = "";
    for (let i = 1; i <= 300; i++) {
      const body = `Code-only branch ${i}\n`;
      input += `commit refs/heads/feature/APP-${i}\ncommitter Test <test@example.invalid> 1793527200 +0000\ndata 10\nCode work\nfrom ${base}\nM 100644 inline code.txt\ndata ${Buffer.byteLength(body)}\n${body}\n`;
    }
    execFileSync("git", ["fast-import", "--quiet"], {
      cwd: f.path,
      input,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const records: { event: string; fields: Record<string, unknown> }[] = [];
    const log = createLogger("debug", [], {}, (_level, event, fields) =>
      records.push({ event, fields }),
    );
    const evidence = await analyzeRepository(
      join(f.path, ".git"),
      repository,
      3,
      undefined,
      now,
      log,
    );
    assert.deepEqual(
      evidence.map((e) => e.issueKey),
      ["APP-900"],
    );
    const commands = records.filter((r) => r.event === "bitbucket.git.started");
    assert.ok(
      commands.length <= 10,
      `${commands.length} processes for 301 branches`,
    );
    assert.equal(commands.filter((r) => r.fields.command === "log").length, 1);
    assert.equal(
      commands.filter((r) => r.fields.command === "rev-list").length,
      1,
    );
    assert.equal(
      commands.filter((r) => r.fields.command === "cat-file").length,
      2,
    );
    assert.ok(
      records.some(
        (r) =>
          r.event === "bitbucket.analysis.progress" &&
          r.fields.branchesProcessed === 300,
      ),
    );
    const saved = JSON.parse(
      readFileSync(join(f.path, ".git", CHECKPOINT_FILE), "utf8"),
    );
    assert.equal(Object.keys(saved.bases.main).length, 300);
    assert.equal(
      records.find((r) => r.event === "bitbucket.analysis.completed")!.fields
        .branches,
      301,
    );
  } finally {
    f.close();
  }
});

test("a repository with no relevant artifacts finishes before per-branch analysis", async () => {
  const f = fixture();
  try {
    const head = f.run("rev-parse", "HEAD");
    execFileSync("git", ["update-ref", "--stdin"], {
      cwd: f.path,
      input: Array.from(
        { length: 300 },
        (_, i) => `create refs/heads/feature/APP-${i + 1} ${head}\n`,
      ).join(""),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const commands: unknown[] = [];
    const log = createLogger("debug", [], {}, (_level, event, fields) => {
      if (event === "bitbucket.git.started") commands.push(fields);
    });
    assert.deepEqual(
      await analyzeRepository(
        join(f.path, ".git"),
        repository,
        3,
        undefined,
        now,
        log,
      ),
      [],
    );
    assert.equal(commands.length, 2);
  } finally {
    f.close();
  }
});

test("batch object reads preserve Unicode, newline paths, missing objects and byte lengths", async () => {
  const f = fixture();
  try {
    const path = "openspec/changes/задача\nс переносом/tasks.md";
    f.write(path, "# Требование\n- [ ] Проверка 😀\n");
    f.commit("APP-1 Unicode artifact");
    const evidence = await f.analyze();
    assert.equal(evidence[0].path, path);
    assert.equal(evidence[0].issueKey, "APP-1");
    f.run("rm", path);
    f.commit("Remove artifact", "2026-12-01T10:00:00Z");
    assert.deepEqual(await f.analyze(), []);
  } finally {
    f.close();
  }
});

test("Jira startup and interval triggers do not repeat the independent Git scheduler", async () => {
  const store = new Store(":memory:");
  let gitCalls = 0,
    jiraCalls = 0;
  const sync = new SyncService(
    store,
    config(),
    async () => {
      jiraCalls++;
      return [issue];
    },
    async () => {
      gitCalls++;
      return [];
    },
  );
  const d = store.saveDashboard({
    ...defaultDashboard(),
    source: {
      jql: "project=APP",
      categories: [category],
      bitbucket: settings(),
    },
  });
  try {
    await sync.run(d.id, "startup");
    await sync.run(d.id, "interval");
    assert.equal(jiraCalls, 2);
    assert.equal(gitCalls, 0);
    await sync.gitSync.run(d.id);
    assert.equal(gitCalls, 1);
    await sync.run(d.id);
    assert.equal(gitCalls, 2);
  } finally {
    await sync.stop();
    store.close();
  }
});
