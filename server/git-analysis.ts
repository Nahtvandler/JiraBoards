import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { DateTime } from "luxon";
import type { GitEvidence, GitRepository, GitRule } from "../shared/git.ts";
import type { DiagnosticLogger } from "./diagnostics.ts";
import { GitCommandError, gitOptionNames } from "./git-diagnostics.ts";
import { readGitObjectInfo, readGitBlobs } from "./git-objects.ts";
import { loadCheckpoints } from "./git-checkpoints.ts";

const execute = promisify(execFile);
export const fingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
// These versions invalidate saved results when detection semantics change.
export const ANALYZER_VERSION = 1;
export async function gitBytes(
  directory: string,
  args: string[],
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
  log?: DiagnosticLogger,
  input?: string,
) {
  signal?.throwIfAborted();
  const started = Date.now();
  const options = gitOptionNames(args.slice(1));
  log?.debug("bitbucket.git.started", { command: args[0], options });
  const operation = execute(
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
      encoding: "buffer",
    },
  );
  operation.child.stdin?.on("error", () => {});
  operation.child.stdin?.end(input);
  const result = await operation.catch((error) => {
    throw new GitCommandError(args[0], error, args.slice(1));
  });
  log?.debug("bitbucket.git.completed", {
    command: args[0],
    options,
    elapsedMs: Date.now() - started,
  });
  return result.stdout;
}
export async function git(
  directory: string,
  args: string[],
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
  log?: DiagnosticLogger,
  input?: string,
) {
  return (await gitBytes(directory, args, signal, env, log, input)).toString(
    "utf8",
  );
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
  return new RegExp(expression + "$", "su").test(value);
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
  baselineQuery: string | null;
  baselinePath: string;
  path: string;
  rule: GitRule;
};
type Plan = Candidate & { currentQuery: string };

export async function analyzeRepository(
  directory: string,
  repository: GitRepository,
  months: number,
  signal?: AbortSignal,
  now = new Date(),
  log?: DiagnosticLogger,
): Promise<GitEvidence[]> {
  const started = Date.now();
  let commandCount = 0;
  const run = (args: string[], input?: string) => {
    commandCount++;
    return git(directory, args, signal, process.env, log, input);
  };
  const binary = (args: string[], input?: string) => {
    commandCount++;
    return gitBytes(directory, args, signal, process.env, log, input);
  };
  const heads = new Map(
    (
      await run([
        "for-each-ref",
        "--format=%(refname:strip=2)%00%(objectname)",
        "refs/heads/",
      ])
    )
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [name, oid] = line.split("\0");
        return [name, oid] as const;
      }),
  );
  const baseHead = heads.get(repository.baseBranch);
  if (!baseHead)
    throw new Error(`Не найдена базовая ветка ${repository.baseBranch}`);
  const branches = [...heads.keys()].filter((ref) =>
    repository.branches.some((p) => glob(p, ref)),
  );
  const progress = (phase: string, fields: Record<string, unknown> = {}) =>
    log?.info("bitbucket.analysis.progress", {
      phase,
      branchesTotal: branches.length,
      ...fields,
    });
  const finish = (
    evidence: GitEvidence[],
    matchingCommits: number,
    objectQueries = 0,
  ) => {
    log?.info("bitbucket.analysis.completed", {
      branches: branches.length,
      matchingCommits,
      objectQueries,
      gitCommands: commandCount,
      elapsedMs: Date.now() - started,
    });
    return evidence;
  };
  if (!branches.length) return finish([], 0);
  const since = DateTime.fromJSDate(now, { zone: "utc" })
    .minus({ months })
    .toISO()!;
  const version = fingerprint([ANALYZER_VERSION, repository.rules]);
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
  const tips = [...new Set(branches.map((branch) => heads.get(branch)!))];
  progress("history");
  // Walk shared commit history once. stdin avoids Windows command-line limits.
  const history = commits(
    await run(
      [
        "log",
        "--stdin",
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
        "--",
        ...pathspecs,
      ],
      tips.join("\n") + "\n",
    ),
  ).filter((commit) => commit.changes.length);
  if (
    !history.some(
      (commit) =>
        !/^(Revert|Merge)\b/i.test(commit.message) &&
        commit.changes.some(
          (change) =>
            ["A", "M", "R"].includes(change.kind) &&
            repository.rules.some((rule) => matches(rule, change.path)),
        ),
    )
  )
    return finish([], history.length);

  progress("graph", { matchingCommits: history.length });
  const graph = new Map<string, string[]>();
  const rank = new Map<string, number>();
  for (const line of (
    await run(
      ["rev-list", "--topo-order", "--parents", "--stdin"],
      [...new Set([...tips, baseHead])].join("\n") + "\n",
    )
  )
    .trim()
    .split("\n")
    .filter(Boolean)) {
    const [oid, ...parents] = line.split(" ");
    graph.set(oid, parents);
    rank.set(oid, rank.size);
  }
  // The complete graph preserves correctness for old branch tips with newer
  // ancestors (non-monotonic commit dates); it contains no source file content.
  const ancestorsOfBase = new Set<string>(),
    stack = [baseHead];
  while (stack.length) {
    const oid = stack.pop()!;
    if (ancestorsOfBase.has(oid)) continue;
    ancestorsOfBase.add(oid);
    stack.push(...(graph.get(oid) ?? []));
  }
  const baseFirstParent = new Set<string>();
  for (let oid: string | undefined = baseHead; oid; oid = graph.get(oid)?.[0])
    baseFirstParent.add(oid);
  const isAncestor = (ancestor: string, tip: string): boolean => {
    if (
      !graph.has(ancestor) ||
      !graph.has(tip) ||
      rank.get(ancestor)! < rank.get(tip)!
    )
      return false;
    const pending = [tip],
      visited = new Set<string>();
    while (pending.length) {
      const oid = pending.pop()!;
      if (oid === ancestor) return true;
      if (visited.has(oid) || rank.get(oid)! > rank.get(ancestor)!) continue;
      visited.add(oid);
      pending.push(...(graph.get(oid) ?? []));
    }
    return false;
  };
  const commonBase = (tip: string) => {
    const pending = [tip],
      visited = new Set<string>();
    let best: string | null = null;
    while (pending.length) {
      const oid = pending.pop()!;
      if (visited.has(oid)) continue;
      visited.add(oid);
      if (ancestorsOfBase.has(oid)) {
        if (!best || rank.get(oid)! < rank.get(best)!) best = oid;
      } else pending.push(...(graph.get(oid) ?? []));
    }
    if (!best) throw new Error("У ветки нет общей истории с базовой веткой");
    return best;
  };
  const firstParent = (tip: string, excluded: (oid: string) => boolean) => {
    const result: string[] = [];
    for (
      let oid: string | undefined = tip;
      oid && !excluded(oid);
      oid = graph.get(oid)?.[0]
    )
      if ((graph.get(oid)?.length ?? 0) < 2) result.push(oid);
    return result;
  };
  const eventBits = new Map(
    history.map((commit, i) => [commit.sha, 1n << BigInt(i)]),
  );
  const reachableEvents = new Map<string, bigint>();
  for (const [oid, parents] of [...graph].reverse()) {
    let mask = eventBits.get(oid) ?? 0n;
    for (const parent of parents) mask |= reachableEvents.get(parent) ?? 0n;
    if (mask) reachableEvents.set(oid, mask);
  }
  const histories = new Map<bigint, Commit[]>();
  const liveBranches = [...heads.keys()].filter(
    (b) => b !== repository.baseBranch && issueKeys(b).length,
  );
  const checkpoints = await loadCheckpoints(
    directory,
    repository.baseBranch,
    liveBranches,
    fingerprint,
    run,
  );
  const plans: Plan[] = [];
  let processed = 0,
    withChanges = 0;
  progress("branches", {
    branchesProcessed: 0,
    matchingCommits: history.length,
  });
  for (const branch of branches) {
    signal?.throwIfAborted();
    const tip = heads.get(branch)!,
      mask = reachableEvents.get(tip) ?? 0n;
    processed++;
    if (processed % 100 === 0) {
      progress("branches", {
        branchesProcessed: processed,
        branchesWithChanges: withChanges,
        matchingCommits: history.length,
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (!mask) continue;
    withChanges++;
    let branchHistory = histories.get(mask);
    if (!branchHistory) {
      branchHistory = history.filter(
        (commit) => (mask & eventBits.get(commit.sha)!) !== 0n,
      );
      histories.set(mask, branchHistory);
    }
    const branchKeys = issueKeys(branch);
    const own = new Set<string>();
    if (branch !== repository.baseBranch && branchKeys.length) {
      let base = checkpoints.bases.get(branch);
      if (!base || !isAncestor(base, tip)) {
        base = commonBase(tip);
        if (base === tip) {
          const topic = firstParent(tip, (oid) => baseFirstParent.has(oid));
          if (topic.length)
            base = graph.get(topic[topic.length - 1])?.[0] ?? base;
        }
        checkpoints.bases.set(branch, base);
      }
      for (const oid of firstParent(tip, (oid) => isAncestor(oid, base!)))
        own.add(oid);
    }
    const candidates = new Map<string, Candidate>();
    for (const commit of branchHistory) {
      const links = new Map<string, "commit" | "branch">();
      if (!/^Revert\b/i.test(commit.message)) {
        if (own.has(commit.sha))
          branchKeys.forEach((key) => links.set(key, "branch"));
        if (!/^Merge\b/i.test(commit.message))
          issueKeys(commit.message).forEach((key) => links.set(key, "commit"));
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
            const baselinePath = change.oldPath ?? change.path,
              parent = graph.get(commit.sha)?.[0];
            candidates.set(key, {
              path: change.path,
              baselinePath,
              rule,
              baselineQuery:
                change.kind === "A" || !parent
                  ? null
                  : `${parent}:${baselinePath}`,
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
    for (const candidate of candidates.values())
      if (matches(candidate.rule, candidate.path))
        plans.push({ ...candidate, currentQuery: `${tip}:${candidate.path}` });
  }
  progress("objects", {
    branchesProcessed: processed,
    branchesWithChanges: withChanges,
    candidates: plans.length,
  });
  const queries = [
    ...new Set(
      plans.flatMap((p) =>
        p.baselineQuery ? [p.currentQuery, p.baselineQuery] : [p.currentQuery],
      ),
    ),
  ];
  const info = await readGitObjectInfo(queries, binary);
  const active = plans.filter((p) => {
    const current = info.get(p.currentQuery),
      baseline = p.baselineQuery ? info.get(p.baselineQuery) : null;
    return (
      current?.type === "blob" &&
      !(p.path === p.baselinePath && current.oid === baseline?.oid)
    );
  });
  const contents = await readGitBlobs(
    [
      ...new Map(
        active.map((p) => {
          const object = info.get(p.currentQuery)!;
          return [object.oid, object] as const;
        }),
      ).values(),
    ],
    binary,
  );
  const evidence = new Map<string, GitEvidence>();
  for (const candidate of active) {
    const content = contents.get(info.get(candidate.currentQuery)!.oid)!;
    if (
      !content.trim() ||
      (candidate.rule.contains && !content.includes(candidate.rule.contains))
    )
      continue;
    const item = { ...candidate.evidence, path: candidate.path };
    evidence.set(`${item.issueKey}:${item.signal}`, item);
  }
  signal?.throwIfAborted();
  await checkpoints.save();
  return finish([...evidence.values()], history.length, queries.length);
}
