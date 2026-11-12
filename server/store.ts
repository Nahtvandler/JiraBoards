import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { GitEvidence } from "../shared/git.ts";
import {
  defaultDashboard,
  defaultSourceSettings,
  sourceSettingsSchema,
  widgetSchema,
  legacyCategories,
  type SourceSettings,
  dashboardInputSchema,
  type Dashboard,
  type DeletedDashboard,
  type DashboardInput,
  type Issue,
} from "../shared/model.ts";
export class Store {
  db: DatabaseSync;
  private sourceDefaults: SourceSettings;
  constructor(path: string, defaults: SourceSettings = defaultSourceSettings) {
    this.sourceDefaults = sourceSettingsSchema.parse(defaults);
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS dashboards (id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT);
      CREATE TABLE IF NOT EXISTS issues (source TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(source,id));
      CREATE TABLE IF NOT EXISTS sync_state (source TEXT PRIMARY KEY, last_success TEXT, error TEXT);
      CREATE TABLE IF NOT EXISTS dashboard_cache (dashboard_id TEXT PRIMARY KEY, connection_key TEXT NOT NULL, source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS git_analysis (id TEXT PRIMARY KEY, payload TEXT NOT NULL DEFAULT '[]', last_success TEXT, error TEXT, version TEXT NOT NULL);`);
    if (
      !this.db
        .prepare("PRAGMA table_info(dashboards)")
        .all()
        .some((column) => column.name === "deleted_at")
    )
      this.db.exec("ALTER TABLE dashboards ADD COLUMN deleted_at TEXT");
    // Import legacy environment defaults once, keeping saved dashboard settings authoritative.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of this.db
        .prepare("SELECT id,payload FROM dashboards")
        .all()) {
        const payload = JSON.parse(row.payload as string);
        const migrationDefaults =
          !payload.source &&
          JSON.stringify(this.sourceDefaults.categories) ===
            JSON.stringify(defaultSourceSettings.categories)
            ? {
                ...this.sourceDefaults,
                categories: [
                  ...this.sourceDefaults.categories,
                  ...legacyCategories(["ai-pdlc"], [], []),
                ],
              }
            : this.sourceDefaults;
        const source = sourceSettingsSchema.parse(
          payload.source ?? migrationDefaults,
        );
        const widgets = (payload.widgets ?? []).map(
          (raw: Record<string, unknown>) => {
            const widget = widgetSchema.parse(raw);
            if (!("categoryIds" in raw) && widget.categoryIds)
              widget.categoryIds = widget.categoryIds.filter((id) =>
                source.categories.some((c) => c.id === id),
              );
            return widget;
          },
        );
        const canonical = dashboardInputSchema.parse({
          ...payload,
          source,
          widgets,
        });
        if (JSON.stringify(payload) !== JSON.stringify(canonical))
          this.db
            .prepare("UPDATE dashboards SET payload=? WHERE id=?")
            .run(JSON.stringify(canonical), row.id);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (!this.db.prepare("SELECT COUNT(*) as n FROM dashboards").get()!.n)
      this.saveDashboard(defaultDashboard());
  }
  private readDashboard(row: Record<string, unknown>): Dashboard {
    const input = dashboardInputSchema.parse(JSON.parse(row.payload as string));
    return {
      ...input,
      source: input.source ?? this.sourceDefaults,
      id: row.id as string,
      updatedAt: row.updated_at as string,
    };
  }
  dashboards(): Dashboard[] {
    return this.db
      .prepare(
        "SELECT * FROM dashboards WHERE deleted_at IS NULL ORDER BY rowid",
      )
      .all()
      .map((row) => this.readDashboard(row));
  }
  deletedDashboards(): DeletedDashboard[] {
    return this.db
      .prepare(
        "SELECT * FROM dashboards WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC,rowid DESC",
      )
      .all()
      .map((row) => ({
        ...this.readDashboard(row),
        deletedAt: row.deleted_at as string,
      }));
  }
  deleteDashboard(id: string): boolean {
    return (
      this.db
        .prepare(
          "UPDATE dashboards SET deleted_at=? WHERE id=? AND deleted_at IS NULL",
        )
        .run(new Date().toISOString(), id).changes > 0
    );
  }
  restoreDashboard(id: string): Dashboard | undefined {
    this.db.prepare("UPDATE dashboards SET deleted_at=NULL WHERE id=?").run(id);
    return this.dashboard(id);
  }
  dashboard(id: string) {
    return this.dashboards().find((d) => d.id === id);
  }
  saveDashboard(input: DashboardInput, id: string = randomUUID()): Dashboard {
    const updatedAt = new Date().toISOString();
    const source =
      input.source ?? this.dashboard(id)?.source ?? this.sourceDefaults;
    const payload = dashboardInputSchema.parse({ ...input, source });
    this.db
      .prepare(
        "INSERT INTO dashboards(id,payload,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at",
      )
      .run(id, JSON.stringify(payload), updatedAt);
    return { ...payload, source: payload.source!, id, updatedAt };
  }
  cachedSource(id: string, connectionKey: string): string | undefined {
    return this.db
      .prepare(
        "SELECT source FROM dashboard_cache WHERE dashboard_id=? AND connection_key=?",
      )
      .get(id, connectionKey)?.source as string | undefined;
  }
  bindSource(id: string, connectionKey: string, source: string) {
    this.db
      .prepare(
        "INSERT INTO dashboard_cache(dashboard_id,connection_key,source) VALUES(?,?,?) ON CONFLICT(dashboard_id) DO UPDATE SET connection_key=excluded.connection_key,source=excluded.source",
      )
      .run(id, connectionKey, source);
  }
  issues(source: string): Issue[] {
    return this.db
      .prepare("SELECT payload FROM issues WHERE source=?")
      .all(source)
      .map((r) => JSON.parse(r.payload as string));
  }
  state(source: string): { lastSuccess: string | null; error: string | null } {
    const row = this.db
      .prepare("SELECT * FROM sync_state WHERE source=?")
      .get(source);
    return {
      lastSuccess: (row?.last_success as string) ?? null,
      error: (row?.error as string) ?? null,
    };
  }
  success(source: string, issues: Issue[]) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const ids = new Set(issues.map((i) => i.id));
      const upsert = this.db.prepare(
        "INSERT INTO issues(source,id,payload) VALUES(?,?,?) ON CONFLICT(source,id) DO UPDATE SET payload=excluded.payload",
      );
      for (const issue of issues)
        upsert.run(source, issue.id, JSON.stringify(issue));
      const remove = this.db.prepare(
        "DELETE FROM issues WHERE source=? AND id=?",
      );
      for (const row of this.db
        .prepare("SELECT id FROM issues WHERE source=?")
        .all(source))
        if (!ids.has(row.id as string)) remove.run(source, row.id);
      this.db
        .prepare(
          "INSERT INTO sync_state(source,last_success,error) VALUES(?,?,NULL) ON CONFLICT(source) DO UPDATE SET last_success=excluded.last_success,error=NULL",
        )
        .run(source, new Date().toISOString());
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  failure(source: string, error: string) {
    this.db
      .prepare(
        "INSERT INTO sync_state(source,error) VALUES(?,?) ON CONFLICT(source) DO UPDATE SET error=excluded.error",
      )
      .run(source, error);
  }
  gitSnapshot(id: string): {
    evidence: GitEvidence[];
    lastSuccess: string | null;
    error: string | null;
    version: string;
  } {
    const row = this.db
      .prepare("SELECT * FROM git_analysis WHERE id=?")
      .get(id);
    return {
      evidence: row ? JSON.parse(row.payload as string) : [],
      lastSuccess: (row?.last_success as string) ?? null,
      error: (row?.error as string) ?? null,
      version: (row?.version as string) ?? "empty",
    };
  }
  gitSuccess(id: string, evidence: GitEvidence[]) {
    this.db
      .prepare(
        "INSERT INTO git_analysis(id,payload,last_success,error,version) VALUES(?,?,?,NULL,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,last_success=excluded.last_success,error=NULL,version=excluded.version",
      )
      .run(
        id,
        JSON.stringify(evidence),
        new Date().toISOString(),
        randomUUID(),
      );
  }
  gitFailure(id: string, error: string) {
    this.db
      .prepare(
        "INSERT INTO git_analysis(id,error,version) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET error=excluded.error,version=excluded.version",
      )
      .run(id, error, randomUUID());
  }
  pruneGit(active: Set<string>) {
    for (const row of this.db.prepare("SELECT id FROM git_analysis").all())
      if (!active.has(row.id as string))
        this.db.prepare("DELETE FROM git_analysis WHERE id=?").run(row.id);
  }
  close() {
    this.db.close();
  }
}
