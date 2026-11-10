import type { Config } from "./config.ts";
import type { Issue, SyncStatus } from "../shared/model.ts";
import { demoIssues } from "./demo.ts";
import { fetchJira } from "./jira.ts";
import type { Store } from "./store.ts";
export class SyncService {
  private pending: Promise<SyncStatus> | null = null;
  private timer?: ReturnType<typeof setInterval>;
  constructor(
    private store: Store,
    private config: Config,
    private loader?: () => Promise<Issue[]>,
  ) {}
  status(): SyncStatus {
    return {
      ...this.store.state(this.config.source),
      running: this.pending !== null,
      count: this.store.issues(this.config.source).length,
      mode: this.config.DATA_MODE,
      intervalMinutes: this.config.SYNC_INTERVAL_MINUTES,
      timezone: this.config.REPORT_TIMEZONE,
      aiLabel: this.config.AI_LABEL,
      aiLabels: this.config.aiLabels,
      jiraUrl: this.config.DATA_MODE === "jira" ? this.config.JIRA_URL : null,
    };
  }
  run(): Promise<SyncStatus> {
    if (this.pending) return this.pending;
    this.pending = Promise.resolve()
      .then(async () => {
        try {
          const issues = this.loader
            ? await this.loader()
            : this.config.DATA_MODE === "demo"
              ? demoIssues(this.config.REPORT_TIMEZONE, this.config.aiLabels)
              : await fetchJira(this.config);
          this.store.success(this.config.source, issues);
        } catch (error) {
          this.store.failure(
            this.config.source,
            error instanceof Error ? error.message : "Ошибка синхронизации",
          );
        }
      })
      .then(() => {
        this.pending = null;
        return this.status();
      });
    return this.pending;
  }
  start() {
    void this.run();
    if (this.config.SYNC_INTERVAL_MINUTES > 0)
      this.timer = setInterval(
        () => void this.run(),
        this.config.SYNC_INTERVAL_MINUTES * 60000,
      );
  }
  stop() {
    clearInterval(this.timer);
  }
}
