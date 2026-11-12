import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  bitbucketLogger,
  type DiagnosticLogger,
  type LogSink,
} from "./diagnostics.ts";
import {
  gitErrorDetails,
  gitFailure,
  gitStageName,
  type GitStage,
} from "./git-diagnostics.ts";
import type {
  BitbucketSettings,
  GitEvidence,
  GitRepository,
  GitStatus,
} from "../shared/git.ts";
import type { Issue } from "../shared/model.ts";
import type { Store } from "./store.ts";
import type { Config } from "./config.ts";
import {
  ANALYZER_VERSION,
  analyzeRepository,
  fingerprint,
  git,
} from "./git-analysis.ts";

export type GitLoader = (
  repository: GitRepository,
  months: number,
  signal: AbortSignal,
) => Promise<GitEvidence[]>;
type Job = { id: string; repository: GitRepository; months: number };
export class GitSyncService {
  private pending = new Map<string, Promise<void>>();
  private controllers = new Map<string, AbortController>();
  private mirrors = new Map<string, Promise<unknown>>();
  private fetchedAt = new Map<string, number>();
  private lanes: Promise<unknown>[] = [Promise.resolve(), Promise.resolve()];
  private nextLane = 0;
  private timer?: ReturnType<typeof setInterval>;
  private scheduled?: Promise<void>;
  private stopped = false;
  constructor(
    private store: Store,
    private config: Config,
    private loader?: GitLoader,
    private logSink?: LogSink,
  ) {}
  private jobs(settings?: BitbucketSettings): Job[] {
    if (this.config.DATA_MODE === "demo") return [];
    return (settings?.repositories ?? []).map((repository) => ({
      id: fingerprint([
        ANALYZER_VERSION,
        this.config.BITBUCKET_URL,
        settings!.months,
        repository,
      ]),
      repository,
      months: settings!.months,
    }));
  }
  private wanted() {
    return new Map(
      this.store
        .dashboards()
        .flatMap((d) => this.jobs(d.source.bitbucket))
        .map((job) => [job.id, job]),
    );
  }
  cancelUnused() {
    const active = new Set(this.wanted().keys());
    for (const [id, controller] of this.controllers)
      if (!active.has(id)) controller.abort();
    this.store.pruneGit(active);
  }
  status(settings?: BitbucketSettings): GitStatus | undefined {
    const jobs = this.jobs(settings);
    if (!jobs.length) return undefined;
    const snapshots = jobs.map((job) => this.store.gitSnapshot(job.id));
    const dates = snapshots
      .map((s) => s.lastSuccess)
      .filter((s): s is string => !!s)
      .sort();
    return {
      running: jobs.some((job) => this.pending.has(job.id)),
      pending: snapshots.some((s) => !s.lastSuccess),
      lastSuccess: dates.length === jobs.length ? dates[0] : null,
      error:
        snapshots
          .map((s, i) =>
            s.error
              ? `${jobs[i].repository.project}/${jobs[i].repository.slug}: ${s.error}`
              : "",
          )
          .filter(Boolean)
          .join("; ") || null,
      repositories: jobs.length,
      months: settings!.months,
      version: fingerprint(
        jobs.map((job, i) => [job.id, snapshots[i].version]),
      ),
    };
  }
  enrich(issues: Issue[], settings?: BitbucketSettings): Issue[] {
    const jobs = this.jobs(settings);
    const snapshots = jobs.map((job) => this.store.gitSnapshot(job.id));
    const ready = jobs.length > 0 && snapshots.every((s) => s.lastSuccess);
    const byKey = new Map<string, GitEvidence[]>();
    if (ready)
      for (const { evidence } of snapshots)
        for (const item of evidence) {
          const entries = byKey.get(item.issueKey) ?? [];
          entries.push(item);
          byKey.set(item.issueKey, entries);
        }
    return issues.map((issue) => {
      // These fields are projections, never written back to the Jira snapshot.
      const { signals: _signals, signalEvidence: _evidence, ...raw } = issue;
      const evidence = byKey.get(issue.key) ?? [];
      return {
        ...raw,
        signals: ready
          ? [...new Set(evidence.map((e) => e.signal))]
          : undefined,
        signalEvidence: ready ? evidence : undefined,
      };
    });
  }
  private async load(
    job: Job,
    signal: AbortSignal,
    log: DiagnosticLogger,
    progress: { stage: GitStage },
  ): Promise<GitEvidence[]> {
    if (this.loader) {
      progress.stage = "analysis";
      return this.loader(job.repository, job.months, signal);
    }
    if (!this.config.BITBUCKET_URL || !this.config.BITBUCKET_TOKEN)
      throw new Error("Задайте BITBUCKET_URL и BITBUCKET_TOKEN на сервере.");
    const url = `${this.config.BITBUCKET_URL}/scm/${encodeURIComponent(job.repository.project)}/${encodeURIComponent(job.repository.slug)}.git`;
    const directory = resolve(
      this.config.BITBUCKET_MIRROR_PATH,
      fingerprint(url) + ".git",
    );
    const requestedAt = Date.now();
    const previous = this.mirrors.get(directory) ?? Promise.resolve();
    const operation = previous
      .catch(() => {})
      .then(async () => {
        signal.throwIfAborted();
        progress.stage = "mirror";
        log.debug("bitbucket.mirror.preparing", { directory });
        await mkdir(directory, { recursive: true });
        progress.stage = "init";
        await git(
          directory,
          ["init", "--bare", directory],
          signal,
          process.env,
          log,
        );
        // Credentials stay in the child environment and are scoped to this origin.
        const env = {
          ...process.env,
          GIT_CONFIG_COUNT: "4",
          GIT_CONFIG_KEY_0: `http.${this.config.BITBUCKET_URL}/.extraHeader`,
          GIT_CONFIG_VALUE_0: `Authorization: Bearer ${this.config.BITBUCKET_TOKEN}`,
          GIT_CONFIG_KEY_1: "http.followRedirects",
          GIT_CONFIG_VALUE_1: "false",
          GIT_CONFIG_KEY_2: "credential.helper",
          GIT_CONFIG_VALUE_2: "",
          GIT_CONFIG_KEY_3: "protocol.file.allow",
          GIT_CONFIG_VALUE_3: "never",
        };
        // Explicit heads keep PR refs and tags out; no checkout or Git LFS download.
        if ((this.fetchedAt.get(directory) ?? 0) < requestedAt) {
          progress.stage = "fetch";
          log.info("bitbucket.fetch.started", { url });
          await git(
            directory,
            [
              "fetch",
              "--atomic",
              "--prune",
              "--no-tags",
              url,
              "+refs/heads/*:refs/heads/*",
            ],
            signal,
            env,
            log,
          );
          this.fetchedAt.set(directory, Date.now());
          log.info("bitbucket.fetch.completed");
        }
        progress.stage = "analysis";
        log.info("bitbucket.analysis.started", {
          months: job.months,
          baseBranch: job.repository.baseBranch,
        });
        return analyzeRepository(
          directory,
          job.repository,
          job.months,
          signal,
          undefined,
          log,
        );
      });
    this.mirrors.set(directory, operation);
    try {
      return await operation;
    } finally {
      if (this.mirrors.get(directory) === operation)
        this.mirrors.delete(directory);
    }
  }
  private runJob(job: Job): Promise<void> {
    const running = this.pending.get(job.id);
    if (running)
      return this.controllers.get(job.id)?.signal.aborted
        ? running.then(() =>
            this.wanted().has(job.id) ? this.runJob(job) : undefined,
          )
        : running;
    if (this.stopped) return Promise.resolve();
    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    const lane = this.nextLane++ % this.lanes.length;
    const operation = this.lanes[lane]
      .catch(() => {})
      .then(async () => {
        const started = Date.now(),
          syncId = randomUUID();
        const progress: { stage: GitStage } = { stage: "configuration" };
        const log = bitbucketLogger(
          this.config,
          {
            syncId,
            repository: `${job.repository.project}/${job.repository.slug}`,
            analysisId: job.id.slice(0, 12),
          },
          this.logSink,
        );
        log.info("bitbucket.sync.started", {
          months: job.months,
          baseBranch: job.repository.baseBranch,
          platform: process.platform,
          proxyConfigured: Boolean(
            process.env.HTTPS_PROXY ||
            process.env.HTTP_PROXY ||
            process.env.https_proxy ||
            process.env.http_proxy,
          ),
          gitCaConfigured: Boolean(
            process.env.GIT_SSL_CAINFO || process.env.SSL_CERT_FILE,
          ),
        });
        try {
          controller.signal.throwIfAborted();
          const evidence = await this.load(
            job,
            controller.signal,
            log,
            progress,
          );
          controller.signal.throwIfAborted();
          progress.stage = "save";
          if (this.wanted().has(job.id))
            this.store.gitSuccess(job.id, evidence);
          log.info("bitbucket.sync.completed", {
            evidence: evidence.length,
            elapsedMs: Date.now() - started,
          });
        } catch (error) {
          if (controller.signal.aborted) {
            log.info("bitbucket.sync.cancelled", {
              stage: progress.stage,
              elapsedMs: Date.now() - started,
            });
            return;
          }
          const failure = gitFailure(error, progress.stage);
          log.error("bitbucket.sync.failed", {
            stage: progress.stage,
            reasonCode: failure.code,
            elapsedMs: Date.now() - started,
            ...gitErrorDetails(error),
          });
          const lastSuccess = this.store.gitSnapshot(job.id).lastSuccess;
          const message = log.redact(
            `${failure.message} [${failure.code}; ${gitStageName[progress.stage]}]. Диагностика: ${syncId}.${lastSuccess ? " Последний успешный результат сохранён." : " Успешного анализа ещё не было."}`,
          );
          if (this.wanted().has(job.id)) this.store.gitFailure(job.id, message);
        }
      })
      .finally(() => {
        this.pending.delete(job.id);
        this.controllers.delete(job.id);
      });
    this.lanes[lane] = operation;
    this.pending.set(job.id, operation);
    return operation;
  }
  async run(dashboardId: string) {
    this.cancelUnused();
    for (const job of this.jobs(
      this.store.dashboard(dashboardId)?.source.bitbucket,
    ))
      await this.runJob(job);
  }
  private runAll(): Promise<void> {
    if (this.scheduled) return this.scheduled;
    this.cancelUnused();
    const jobs = [...this.wanted().values()];
    let cursor = 0;
    const worker = async () => {
      while (cursor < jobs.length && !this.stopped)
        await this.runJob(jobs[cursor++]);
    };
    this.scheduled = Promise.all(
      Array.from({ length: Math.min(2, jobs.length) }, worker),
    )
      .then(() => {})
      .finally(() => {
        this.scheduled = undefined;
      });
    return this.scheduled;
  }
  start() {
    this.stopped = false;
    bitbucketLogger(this.config, {}, this.logSink).info(
      "bitbucket.scheduler_started",
      {
        intervalMinutes: this.config.BITBUCKET_SYNC_INTERVAL_MINUTES,
        repositories: this.wanted().size,
      },
    );
    void this.runAll();
    if (this.config.BITBUCKET_SYNC_INTERVAL_MINUTES > 0)
      this.timer = setInterval(
        () => void this.runAll(),
        this.config.BITBUCKET_SYNC_INTERVAL_MINUTES * 60000,
      );
  }
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    for (const controller of this.controllers.values()) controller.abort();
    await Promise.allSettled([...this.pending.values()]);
    if (this.scheduled) await this.scheduled;
  }
}
