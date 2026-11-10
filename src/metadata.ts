import type { Options, SyncStatus } from "../shared/model.ts";
import { api } from "./api.ts";

export const metadataPollDelay = (running: boolean) => (running ? 3000 : 30000);

// Status is cheap and local. Filter options only change with the cached Jira
// snapshot; repeated status checks must not download them again.
export function createMetadataLoader(
  dependencies: {
    status?: (id: string, signal: AbortSignal) => Promise<SyncStatus>;
    options?: (id: string, signal: AbortSignal) => Promise<Options>;
  } = {},
) {
  const fetchStatus =
    dependencies.status ??
    ((id, signal) =>
      api<SyncStatus>(
        `/status?dashboardId=${encodeURIComponent(id)}`,
        undefined,
        "GET",
        signal,
      ));
  const fetchOptions =
    dependencies.options ??
    ((id, signal) =>
      api<Options>(
        `/options?dashboardId=${encodeURIComponent(id)}`,
        undefined,
        "GET",
        signal,
      ));
  const cached = new Map<string, { version: string; options: Options }>();
  const pending = new Map<
    string,
    {
      controller: AbortController;
      promise: Promise<{ status: SyncStatus; options: Options }>;
    }
  >();
  return {
    load(id: string) {
      const previous = pending.get(id);
      if (previous) return previous.promise;
      const controller = new AbortController();
      const promise = Promise.resolve()
        .then(async () => {
          const status = await fetchStatus(id, controller.signal);
          controller.signal.throwIfAborted();
          let entry = cached.get(id);
          if (!entry || entry.version !== status.dataVersion) {
            const options = await fetchOptions(id, controller.signal);
            controller.signal.throwIfAborted();
            entry = { version: status.dataVersion, options };
            cached.set(id, entry);
          }
          return { status, options: entry.options };
        })
        .finally(() => {
          if (pending.get(id)?.controller === controller) pending.delete(id);
        });
      pending.set(id, { controller, promise });
      return promise;
    },
    abort(id: string) {
      pending.get(id)?.controller.abort();
      pending.delete(id);
    },
  };
}
