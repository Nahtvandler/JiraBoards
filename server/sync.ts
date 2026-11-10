import { randomUUID } from "node:crypto";
import { jiraLogger, errorDetails } from "./diagnostics.ts";
import { configForSource, type Config } from "./config.ts";
import type { Dashboard, Issue, SyncStatus } from "../shared/model.ts";
import { demoIssues } from "./demo.ts";
import { fetchJira } from "./jira.ts";
import type { Store } from "./store.ts";

export class DashboardNotFound extends Error {}

export class SyncService {
  private pending = new Map<string, Promise<void>>();
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private scheduled: Promise<void> | null = null;
  constructor(
    private store: Store,
    private config: Config,
    private loader?: (config: Config) => Promise<Issue[]>,
  ) {}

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
  remember(id: string) {
    const config = this.configuration(id),
      active = this.activeSource(id, config);
    if (this.store.state(active).lastSuccess)
      this.store.bindSource(id, config.connectionKey, active);
  }
  issues(id?: string): Issue[] {
    const dashboard = this.dashboard(id),
      config = this.configuration(dashboard.id);
    return this.store.issues(this.activeSource(dashboard.id, config));
  }
  status(id?: string): SyncStatus {
    const dashboard = this.dashboard(id),
      config = this.configuration(dashboard.id);
    const active = this.activeSource(dashboard.id, config);
    return {
      dashboardId: dashboard.id,
      stale: active !== config.source,
      lastSuccess: this.store.state(active).lastSuccess,
      error: this.store.state(config.source).error,
      running: this.pending.has(config.source),
      count: this.store.issues(active).length,
      mode: config.DATA_MODE,
      intervalMinutes: config.SYNC_INTERVAL_MINUTES,
      timezone: config.REPORT_TIMEZONE,
      aiLabel: dashboard.source.aiLabels[0] ?? "",
      aiLabels: config.aiLabels,
      jiraUrl: config.DATA_MODE === "jira" ? config.JIRA_URL : null,
    };
  }
  async run(id?: string): Promise<SyncStatus> {
    const dashboard = this.dashboard(id),
      config = this.configuration(dashboard.id);
    if (this.stopped) return this.status(dashboard.id);
    let pending = this.pending.get(config.source);
    if (!pending) {
      pending = Promise.resolve()
        .then(async () => {
          const started = Date.now(),
            syncId = randomUUID();
          const log = jiraLogger(config, {
            syncId,
            dashboardId: dashboard.id,
            source: config.source.slice(0, 12),
          });
          log.info("sync.started", {
            mode: config.DATA_MODE,
            jiraType: config.JIRA_TYPE,
            ...(config.DATA_MODE === "jira" ? { url: config.JIRA_URL } : {}),
          });
          try {
            const issues = this.loader
              ? await this.loader(config)
              : config.DATA_MODE === "demo"
                ? demoIssues(config.REPORT_TIMEZONE, config.aiLabels)
                : await fetchJira(config, fetch, { logger: log });
            this.store.success(config.source, issues);
            log.info("sync.completed", {
              issues: issues.length,
              elapsedMs: Date.now() - started,
            });
          } catch (error) {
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
        .finally(() => this.pending.delete(config.source));
      this.pending.set(config.source, pending);
    }
    await pending;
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
  private runAll(): Promise<void> {
    if (this.scheduled) return this.scheduled;
    this.scheduled = Promise.resolve()
      .then(async () => {
        const ids = this.store.dashboards().map((d) => d.id);
        let cursor = 0;
        const worker = async () => {
          while (cursor < ids.length && !this.stopped)
            await this.run(ids[cursor++]);
        };
        await Promise.all(
          Array.from({ length: Math.min(2, ids.length) }, worker),
        );
      })
      .finally(() => {
        this.scheduled = null;
      });
    return this.scheduled;
  }
  start() {
    this.stopped = false;
    void this.runAll();
    if (this.config.SYNC_INTERVAL_MINUTES > 0)
      this.timer = setInterval(
        () => void this.runAll(),
        this.config.SYNC_INTERVAL_MINUTES * 60000,
      );
  }
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    if (this.scheduled) await this.scheduled;
    await Promise.allSettled([...this.pending.values()]);
  }
}
