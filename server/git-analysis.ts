import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { DateTime } from "luxon";
import type { GitEvidence, GitRepository, GitRule } from "../shared/git.ts";
import type { DiagnosticLogger } from "./diagnostics.ts";
import { GitCommandError, gitOptionNames } from "./git-diagnostics.ts";

const execute = promisify(execFile);
export const fingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
// These versions invalidate saved results when detection semantics change.
export const ANALYZER_VERSION = 1;
export async function git(
  directory: string,
  args: string[],
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
  log?: DiagnosticLogger,
) {
  signal?.throwIfAborted();
  const started = Date.now();
  const options = gitOptionNames(args.slice(1));
  log?.debug("bitbucket.git.started", { command: args[0], options });
  const result = await execute(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.longpaths=true",
      "-c",
      "diff.external=",
      "--git-dir",
      directory,
      ...args,
    ],
    {
      signal,
      env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      timeout: 300000,
      maxBuffer: 64 * 1024 * 1024,
      encoding: "utf8",
    },
  ).catch((error) => {
    throw new GitCommandError(args[0], error, args.slice(1));
  });
  log?.debug("bitbucket.git.completed", {
    command: args[0],
    options,
    elapsedMs: Date.now() - started,
  });
  return result.stdout;
}
export function glob(pattern: string, value: string): boolean {
  let expression = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*" && pattern[i + 1] === "*") {
      i++;
      if (pattern[i + 1] === "/") {
        i++;
        expression += "(?:.*/)?";
      } else expression += ".*";
    } else if (c === "*") expression += "[^/]*";
    else if (c === "?") expression += "[^/]";
    else expression += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(expression + "$", "u").test(value);
}
export function issueKeys(text: string): string[] {
  return [
    ...new Set(
      [
        ...text.matchAll(
          /(?:^|[^A-Za-z0-9_])([A-Z][A-Z0-9_]*-[1-9][0-9]*)(?![A-Za-z0-9])/g,
        ),
      ].map((m) => m[1]),
    ),
  ];
}
const matches = (rule: GitRule, path: string) =>
  rule.include.some((p) => glob(p, path)) &&
  !rule.exclude.some((p) => glob(p, path));
type Change = { kind: string; path: string; oldPath?: string };
type Commit = { sha: string; message: string; changes: Change[] };
// NUL-separated paths also support whitespace, newlines and names looking like SHAs.
function commits(output: string): Commit[] {
  const tokens = output.split("\0"),
    result: Commit[] = [];
  let i = 0;
  while (i < tokens.length) {
    if (!tokens[i]) {
      i++;
      continue;
    }
    const sha = tokens[i++];
    if (!/^[a-f0-9]{40,64}$/.test(sha))
      throw new Error("Некорректный ответ Git");
    i++; // committer timestamp; Git already applies the date range.
    const message = tokens[i++],
      changes: Change[] = [];
    while (i < tokens.length && tokens[i]) {
      const status = tokens[i++].trim();
      if (!/^[AMDTUXBRC][0-9]*$/.test(status))
        throw new Error("Некорректный diff Git");
      const path = tokens[i++];
      if (/^[RC]/.test(status))
        changes.push({ kind: status[0], oldPath: path, path: tokens[i++] });
      else changes.push({ kind: status[0], path });
    }
    result.push({ sha, message, changes });
  }
  return result;
}
type Candidate = {
  evidence: GitEvidence;
  baseline: string | null;
  baselinePath: string;
  path: string;
  rule: GitRule;
};

export async function analyzeRepository(
  directory: string,
  repository: GitRepository,
  months: number,
  signal?: AbortSignal,
  now = new Date(),
  log?: DiagnosticLogger,
): Promise<GitEvidence[]> {
  const run = (args: string[]) =>
    git(directory, args, signal, process.env, log);
  const refs = (
    await run(["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"])
  )
    .trim()
    .split("\n")
    .filter(Boolean);
  if (!refs.includes(repository.baseBranch))
    throw new Error(`Не найдена базовая ветка ${repository.baseBranch}`);
  const branches = refs.filter((ref) =>
    repository.branches.some((p) => glob(p, ref)),
  );
  const since = DateTime.fromJSDate(now, { zone: "utc" })
    .minus({ months })
    .toISO()!;
  const version = fingerprint([ANALYZER_VERSION, repository.rules]);
  // Ask Git for relevant directories; avoid materializing every code diff.
  const roots = repository.rules
    .flatMap((rule) => rule.include)
    .map((pattern) => {
      const wildcard = pattern.search(/[?*]/);
      if (wildcard < 0) return pattern;
      const prefix = pattern.slice(0, wildcard);
      return prefix.slice(0, prefix.lastIndexOf("/") + 1).replace(/\/$/, "");
    });
  const pathspecs = roots.some((root) => !root)
    ? []
    : [...new Set(roots)].map((root) => `:(literal)${root}`);
  const evidence = new Map<string, GitEvidence>();
  const objectCache = new Map<string, string | null>();
  const object = async (revision: string): Promise<string | null> => {
    if (objectCache.has(revision)) return objectCache.get(revision)!;
    // --verify with --end-of-options keeps refs/paths out of the option parser.
    const out = await run([
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      revision,
    ]).catch((e) => {
      signal?.throwIfAborted();
      if (e.code === 1) return "";
      throw e;
    });
    const oid = out.trim() || null;
    objectCache.set(revision, oid);
    return oid;
  };
  // Keep branch checkpoints in the single local config file. Loose refs would
  // add two SHA-256 path segments plus .lock and exceed Windows path limits.
  const checkpointSection = `jiraboards-${fingerprint(repository.baseBranch)}`;
  const checkpointKey = (branch: string) =>
    `${checkpointSection}.base-${fingerprint(branch)}`;
  const absentIsEmpty = (error: unknown) => {
    signal?.throwIfAborted();
    if (error instanceof GitCommandError && error.code === 1) return "";
    throw error;
  };
  const checkpoints = new Map(
    (
      await run([
        "config",
        "--local",
        "--get-regexp",
        `^${checkpointSection}\\.base-`,
      ]).catch(absentIsEmpty)
    )
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const separator = line.indexOf(" ");
        return [line.slice(0, separator), line.slice(separator + 1)] as const;
      }),
  );
  const liveBranches = refs.filter(
    (b) => b !== repository.baseBranch && issueKeys(b).length,
  );
  const activeCheckpoints = new Set(liveBranches.map(checkpointKey));
  for (const key of checkpoints.keys()) {
    if (!activeCheckpoints.has(key)) {
      await run(["config", "--local", "--unset-all", key]);
      checkpoints.delete(key);
    }
  }
  // Upgrade old mirrors in place, preserving fork points even after a merge.
  // The config write must finish before removing its previous ref.
  const legacyPrefix = `refs/jiraboards/bases/${fingerprint(repository.baseBranch)}/`;
  const legacyKeys = new Map(
    liveBranches.map((branch) => [
      legacyPrefix + fingerprint(branch),
      checkpointKey(branch),
    ]),
  );
  for (const line of (
    await run([
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      legacyPrefix,
    ])
  )
    .trim()
    .split("\n")
    .filter(Boolean)) {
    const [ref, oid] = line.split(" ");
    const key = legacyKeys.get(ref);
    if (key && !checkpoints.has(key)) {
      await run(["config", "--local", key, oid]);
      checkpoints.set(key, oid);
    }
    await run(["update-ref", "-d", ref]);
  }
  for (const branch of branches) {
    signal?.throwIfAborted();
    const ref = `refs/heads/${branch}`,
      branchKeys = issueKeys(branch);
    let branchRange: string | null = null;
    if (branch !== repository.baseBranch && branchKeys.length) {
      const checkpoint = checkpointKey(branch);
      const saved = checkpoints.get(checkpoint);
      let base =
        saved && /^[a-f0-9]{40,64}$/.test(saved)
          ? await object(`${saved}^{commit}`)
          : null;
      const ancestor = base
        ? await run(["merge-base", "--is-ancestor", base, ref])
            .then(() => true)
            .catch((e) => {
              signal?.throwIfAborted();
              if (e.code === 1) return false;
              throw e;
            })
        : false;
      if (!base || !ancestor) {
        base = (
          await run(["merge-base", `refs/heads/${repository.baseBranch}`, ref])
        ).trim();
        if (base === (await object(ref))) {
          // A regular merge can still reveal topic commits off main's first parent.
          // Seed the exclusion before the topic tip: when that tip is already
          // reachable from base, the opposite order can produce an empty walk.
          const topic = (
            await run([
              "rev-list",
              "--reverse",
              "--first-parent",
              "--no-merges",
              "--exclude-first-parent-only",
              `^refs/heads/${repository.baseBranch}`,
              ref,
              "--",
            ])
          )
            .trim()
            .split("\n")
            .filter(Boolean);
          if (topic.length) base = (await object(`${topic[0]}^`)) ?? base;
        }
        await run(["config", "--local", checkpoint, base]);
        checkpoints.set(checkpoint, base);
      }
      branchRange = `${base}..${ref}`;
    }
    // Only branch-specific commits inherit the key in its name.
    const own = new Set(
      branchRange
        ? (
            await run([
              "rev-list",
              "--first-parent",
              "--no-merges",
              branchRange,
              "--",
            ])
          )
            .trim()
            .split("\n")
        : [],
    );
    const history = commits(
      await run([
        "log",
        "--reverse",
        "--topo-order",
        "--full-history",
        "--root",
        "--find-renames",
        "--diff-merges=first-parent",
        `--since-as-filter=${since}`,
        `--until=${now.toISOString()}`,
        "--format=%x00%H%x00%ct%x00%B",
        "--name-status",
        "-z",
        ref,
        "--",
        ...pathspecs,
      ]),
    );
    const candidates = new Map<string, Candidate>();
    for (const commit of history) {
      const fromMessage = /^Merge\b/i.test(commit.message)
        ? []
        : issueKeys(commit.message);
      // An explicit revert cannot become positive evidence by quoting a task key.
      const isRevert = /^Revert\b/i.test(commit.message);
      const links = new Map<string, "commit" | "branch">();
      if (!isRevert) {
        if (own.has(commit.sha))
          branchKeys.forEach((key) => links.set(key, "branch"));
        fromMessage.forEach((key) => links.set(key, "commit"));
      }
      for (const change of commit.changes) {
        if (change.kind === "R") {
          const moved: [string, Candidate][] = [];
          for (const [key, candidate] of candidates)
            if (candidate.path === change.oldPath) {
              candidates.delete(key);
              candidate.path = change.path;
              moved.push([
                `${candidate.evidence.issueKey}:${candidate.rule.id}:${change.path}`,
                candidate,
              ]);
            }
          for (const [key, candidate] of moved) candidates.set(key, candidate);
        }
        if (change.kind === "D") {
          for (const [key, candidate] of candidates)
            if (candidate.path === change.path) candidates.delete(key);
          continue;
        }
        if (!["A", "M", "R"].includes(change.kind)) continue;
        for (const rule of repository.rules) {
          if (!matches(rule, change.path)) continue;
          for (const [issueKey, linkedBy] of links) {
            const key = `${issueKey}:${rule.id}:${change.path}`;
            if (candidates.has(key)) continue;
            const baselinePath = change.oldPath ?? change.path;
            const baseline =
              change.kind === "A"
                ? null
                : await object(`${commit.sha}^:${baselinePath}`);
            candidates.set(key, {
              path: change.path,
              baseline,
              baselinePath,
              rule,
              evidence: {
                issueKey,
                linkedBy,
                signal: rule.id,
                repository: `${repository.project}/${repository.slug}`,
                branch,
                commit: commit.sha,
                path: change.path,
                ruleVersion: version,
              },
            });
          }
        }
      }
    }
    for (const candidate of candidates.values()) {
      if (!matches(candidate.rule, candidate.path)) continue;
      const current = await object(`${ref}:${candidate.path}`);
      if (
        !current ||
        (candidate.path === candidate.baselinePath &&
          current === candidate.baseline)
      )
        continue;
      const content = await run(["cat-file", "blob", current]);
      if (
        !content.trim() ||
        (candidate.rule.contains && !content.includes(candidate.rule.contains))
      )
        continue;
      const item = { ...candidate.evidence, path: candidate.path };
      // One current explanation per task and signal in each repository is enough.
      evidence.set(`${item.issueKey}:${item.signal}`, item);
    }
  }
  return [...evidence.values()];
}
