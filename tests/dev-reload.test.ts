import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import express from "express";
import { attachDevReload } from "../server/dev-reload.ts";

test("dev reload delivers revisions over a single SSE request and closes connections during cleanup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pdlc-sse-"));
  const file = join(dir, "dev-reload.json");
  await writeFile(file, JSON.stringify({ revision: "first" }));
  const app = express();
  let requests = 0;
  app.use((_req, _res, next) => {
    requests++;
    next();
  });
  const dispose = attachDevReload(app, file, { interval: 20 });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 10000);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/__dev/events`,
      { signal: abort.signal },
    );
    assert.match(response.headers.get("content-type")!, /text\/event-stream/);
    reader = response.body!.getReader();
    let text = "";
    const until = async (part: string) => {
      while (!text.includes(part)) {
        const next = await reader!.read();
        assert.equal(next.done, false);
        text += new TextDecoder().decode(next.value);
      }
    };
    await until('"revision":"first"');
    await writeFile(file, JSON.stringify({ revision: "second" }));
    await until('"revision":"second"');
    assert.match(text, /event: revision/);
    assert.equal(requests, 1);
    dispose();
    while (!(await reader.read()).done) {
      /* Drain the closing stream. */
    }
  } finally {
    clearTimeout(timer);
    abort.abort();
    dispose();
    await reader?.cancel().catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
