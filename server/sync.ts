import { randomUUID } from "node:crypto";
import { jiraLogger, errorDetails } from "./diagnostics.ts";
import { configForSource, jqlFingerprint, type Config } from "./config.ts";
import type {
  Dashboard,
  Issue,
  SyncStatus,
  SyncProgress,
} from "../shared/model.ts";
import { missingComponentData } from "../shared/categories.ts";
import { demoIssues } from "./demo.ts";
import { fetchJira } from "./jira.ts";
import type { Store } from "./store.ts";
import { GitSyncService, type GitLoader } from "./git-sync.ts";

type SyncTrigger =
  "manual" | "startup" | "interval" | "settings" | "new-dashboard" | "restore";

export class DashboardNotFound extends Error {}

export class SyncService {
  readonly gitSync: GitSyncService;
  private pending = new Map<string, Promise<void>>();
  private controllers = new Map<string, AbortController>();
  private progress = new Map<string, SyncProgress>();
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private started = false;
  private scheduled: Promise<void> | null = null;
  constructor(
    private store: Store,
    private config: Config,
    private loader?: (config: Config, signal?: AbortSignal) => Promise<Issue[]>,
    gitLoader?: GitLoader,
  ) {
    this.gitSync = new GitSyncService(store, config, gitLoader);
  }

  private dashboard(id?: string): Dashboard {
    const dashboard = id
      ? this.store.dashboard(id)
      : this.store.dashboards()[0];
    if (!dashboard) throw new DashboardNotFound("Дашборд не найден.");
    return dashboard;
  }
  configuration(id?: string): Config {
    return configForSource(this.config, this.dashboard(id).source);
  }
  private activeSource(id: string, config: Config): string {
    if (this.store.state(config.source).lastSuccess) return config.source;
    return this.store.cachedSource(id, config.connectionKey) ?? config.source;
  }
  cancelUnused() {
    this.gitSync.cancelUnused();
    const wanted = new Set(
      this.store
        .dashboards()
        .map((d) => configForSource(this.config, d.source).source),
    );
    for (const [key, controller] of this.controllers)
      if (!wanted.has(key) && !controller.signal.aborted)
        controller.abort(
          new DOMException("Dashboard JQL changed", "AbortError"),
        );
  }
  remember(id: string) {
    const config = this.configuration(id),
      active = this.activeSource(id, config);
    if (this.store.state(active).lastSuccess)
      this.store.bindSource(id, config.connectionKey, active);
  }
  issues(id?: string): Issue[] {
    const dashboard = this.dashboard(id),
      config = this.configuration(dashboard.id);
    const issues = this.store.issues(this.activeSource(dashboard.id, config));
    return this.config.DATA_MODE === "demo"
      ? issues
      : this.gitSync.enrich(issues, dashboard.source.bitbucket);
  }
  status(id?: string): SyncStatus {
    const dashboard = this.dashboard(id);
    return this.snapshotStatus(
      dashboard,
      configForSource(this.config, dashboard.source),
    );
  }
  private snapshotStatus(dashboard: Dashboard, config: Config): SyncStatus {
    const active = this.activeSource(dashboard.id, config);
    const issues = this.store.issues(active);
    const git = this.gitSync.status(dashboard.source.bitbucket);
    return {
      queryHash: jqlFingerprint(config.JIRA_JQL),
      progress: this.pending.has(config.source)
        ? (this.progress.get(config.source) ?? null)
        : null,
      dataVersion: `${active}:${this.store.state(active).lastSuccess ?? "empty"}:${git?.version ?? "no-git"}`,
      ...(git ? { git } : {}),
      dashboardId: dashboard.id,
      stale: active !== config.source,
      lastSuccess: this.store.state(active).lastSuccess,
      error: this.store.state(config.source).error,
      running: this.pending.has(config.source),
      count: issues.length,
      fieldsPending: missingComponentData(issues, config.categories),
      mode: config.DATA_MODE,
      intervalMinutes: config.SYNC_INTERVAL_MINUTES,
      timezone: config.REPORT_TIMEZONE,
      categories: dashboard.source.categories,
      jiraUrl: config.DATA_MODE === "jira" ? config.JIRA_URL : null,
    };
  }
  async run(id?: string, trigger: SyncTrigger = "manual"): Promise<SyncStatus> {
    const dashboard = this.dashboard(id),
      config = this.configuration(dashboard.id);
    if (this.stopped) return this.status(dashboard.id);
    this.cancelUnused();
    // Git owns its startup and interval scheduler; do not enqueue a second scan
    // from every Jira group after the previous Git job has already completed.
    const gitPending =
      trigger === "startup" || trigger === "interval"
        ? Promise.resolve()
        : this.gitSync.run(dashboard.id);
    if (this.controllers.get(config.source)?.signal.aborted) {
      await this.pending.get(config.source);
      if (!this.store.dashboard(dashboard.id))
        return this.snapshotStatus(dashboard, config);
      return this.configuration(dashboard.id).source === config.source
        ? this.run(dashboard.id, trigger)
        : this.status(dashboard.id);
    }
    let pending = this.pending.get(config.source);
    if (!pending) {
      const controller = new AbortController();
      this.controllers.set(config.source, controller);
      pending = Promise.resolve()
        .then(async () => {
          const started = Date.now(),
            syncId = randomUUID();
          const log = jiraLogger(config, {
            syncId,
            dashboardId: dashboard.id,
            source: config.source.slice(0, 12),
            queryHash: jqlFingerprint(config.JIRA_JQL),
          });
          log.info("sync.started", {
            trigger,
            mode: config.DATA_MODE,
            jiraType: config.JIRA_TYPE,
            ...(config.DATA_MODE === "jira" ? { url: config.JIRA_URL } : {}),
          });
          try {
            const issues = this.loader
              ? await this.loader(config, controller.signal)
              : config.DATA_MODE === "demo"
                ? demoIssues(config.REPORT_TIMEZONE, config.categories)
                : await fetchJira(config, fetch, {
                    logger: log,
                    signal: controller.signal,
                    onProgress: (value) => {
                      if (!controller.signal.aborted)
                        this.progress.set(config.source, value);
                    },
                  });
            controller.signal.throwIfAborted();
            if (missingComponentData(issues, config.categories))
              log.warn("jira.components_unavailable", {
                issuesWithoutComponents: issues.filter(
                  (issue) => !Array.isArray(issue.components),
                ).length,
              });
            this.store.success(config.source, issues);
            log.info("sync.completed", {
              issues: issues.length,
              elapsedMs: Date.now() - started,
            });
          } catch (error) {
            if (controller.signal.aborted) {
              log.info("sync.cancelled", {
                reason: this.stopped
                  ? "server-stopping"
                  : "query-no-longer-used",
                elapsedMs: Date.now() - started,
              });
              return;
            }
            log.error("sync.failed", {
              elapsedMs: Date.now() - started,
              causes: errorDetails(error),
            });
            this.store.failure(
              config.source,
              log.redact(
                error instanceof Error ? error.message : "Ошибка синхронизации",
              ),
            );
          }
        })
        .finally(() => {
          this.pending.delete(config.source);
          this.controllers.delete(config.source);
          this.progress.delete(config.source);
        });
      this.pending.set(config.source, pending);
    }
    await Promise.all([pending, gitPending]);
    if (!this.store.dashboard(dashboard.id))
      return this.snapshotStatus(dashboard, config);
    // An obsolete in-flight query may fill its cache but must not replace a
    // dashboard's current pointer after the user changes its settings.
    if (
      this.configuration(dashboard.id).source === config.source &&
      this.store.state(config.source).lastSuccess
    ) {
      this.store.bindSource(dashboard.id, config.connectionKey, config.source);
    }
    return this.status(dashboard.id);
  }
  private runAll(trigger: "startup" | "interval"): Promise<void> {
    if (this.scheduled) return this.scheduled;
    this.scheduled = Promise.resolve()
      .then(async () => {
        const grouped = new Map<string, string[]>();
        for (const dashboard of this.store.dashboards()) {
          const key = configForSource(this.config, dashboard.source).source;
          const ids = grouped.get(key) ?? [];
          ids.push(dashboard.id);
          grouped.set(key, ids);
        }
        const groups = [...grouped.values()];
        let cursor = 0;
        const worker = async () => {
          while (cursor < groups.length && !this.stopped) {
            // Start all dashboards for this query together: run() coalesces
            // their download and independently updates each cache pointer.
            await Promise.all(
              groups[cursor++]
                .filter((id) => this.store.dashboard(id))
                .map((id) => this.run(id, trigger)),
            );
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(2, groups.length) }, worker),
        );
      })
      .finally(() => {
        this.scheduled = null;
      });
    return this.scheduled;
  }
  start() {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.gitSync.start();
    jiraLogger(this.config).info("sync.scheduler_started", {
      intervalMinutes: this.config.SYNC_INTERVAL_MINUTES,
      dashboards: this.store.dashboards().length,
    });
    void this.runAll("startup");
    if (this.config.SYNC_INTERVAL_MINUTES > 0)
      this.timer = setInterval(
        () => void this.runAll("interval"),
        this.config.SYNC_INTERVAL_MINUTES * 60000,
      );
  }
  async stop() {
    this.started = false;
    this.stopped = true;
    clearInterval(this.timer);
    const gitStopped = this.gitSync.stop();
    for (const controller of this.controllers.values())
      controller.abort(new DOMException("Server stopping", "AbortError"));
    if (this.scheduled) await this.scheduled;
    await Promise.allSettled([...this.pending.values()]);
    await gitStopped;
  }
}
