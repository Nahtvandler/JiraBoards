import { readFile } from "node:fs/promises";
import { watchFile, unwatchFile } from "node:fs";
import type { Express, Response } from "express";

// Attached only by the development launcher. A single SSE connection replaces
// browser polling; the revision file is private to the compiled server folder.
export function attachDevReload(
  app: Express,
  revisionFile: string,
  options: { interval?: number; heartbeatMs?: number } = {},
) {
  const clients = new Set<Response>();
  let revision: string | undefined;
  let disposed = false;
  const readRevision = async () => {
    try {
      const value = JSON.parse(await readFile(revisionFile, "utf8")).revision;
      return typeof value === "string" ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const send = (res: Response, value: string) => {
    if (!res.destroyed && !res.writableEnded)
      res.write(
        `event: revision\ndata: ${JSON.stringify({ revision: value })}\n\n`,
      );
  };
  const changed = () => {
    void readRevision().then((next) => {
      if (disposed || !next || next === revision) return;
      revision = next;
      for (const client of clients) send(client, next);
    });
  };
  watchFile(
    revisionFile,
    { interval: options.interval ?? 200, persistent: false },
    changed,
  );
  app.get("/__dev/events", (_req, res) => {
    if (disposed) {
      res.sendStatus(503);
      return;
    }
    res
      .status(200)
      .set({
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
    res.flushHeaders();
    res.write(": connected\nretry: 3000\n\n");
    clients.add(res);
    res.once("close", () => clients.delete(res));
    void readRevision().then((next) => {
      if (!disposed && next && clients.has(res)) send(res, next);
    });
  });
  const heartbeat = setInterval(() => {
    for (const client of clients)
      if (!client.destroyed) client.write(": keep-alive\n\n");
  }, options.heartbeatMs ?? 20000);
  heartbeat.unref();
  return () => {
    disposed = true;
    unwatchFile(revisionFile, changed);
    clearInterval(heartbeat);
    for (const client of clients) client.end();
    clients.clear();
  };
}
