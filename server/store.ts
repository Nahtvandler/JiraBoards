import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import {
  defaultDashboard,
  dashboardInputSchema,
  type Dashboard,
  type DashboardInput,
  type Issue,
} from "../shared/model.ts";
export class Store {
  db: DatabaseSync;
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS dashboards (id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS issues (source TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(source,id));
      CREATE TABLE IF NOT EXISTS sync_state (source TEXT PRIMARY KEY, last_success TEXT, error TEXT);`);
    if (!this.db.prepare("SELECT COUNT(*) as n FROM dashboards").get()!.n)
      this.saveDashboard(defaultDashboard());
  }
  dashboards(): Dashboard[] {
    return this.db
      .prepare("SELECT * FROM dashboards ORDER BY rowid")
      .all()
      .map((r) => ({
        ...dashboardInputSchema.parse(JSON.parse(r.payload as string)),
        id: r.id as string,
        updatedAt: r.updated_at as string,
      }));
  }
  dashboard(id: string) {
    return this.dashboards().find((d) => d.id === id);
  }
  saveDashboard(input: DashboardInput, id: string = randomUUID()): Dashboard {
    const updatedAt = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO dashboards(id,payload,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at",
      )
      .run(id, JSON.stringify(input), updatedAt);
    return { ...input, id, updatedAt };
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
  close() {
    this.db.close();
  }
}
