import { GitCommandError } from "./git-diagnostics.ts";

export type GitBinaryRunner = (
  args: string[],
  input?: string,
) => Promise<Buffer>;
export type GitObjectInfo = { oid: string; type: string; size: number };

// Batch mode uses NUL-delimited input, so filenames with newlines remain valid.
export async function readGitObjectInfo(
  queries: string[],
  run: GitBinaryRunner,
) {
  const result = new Map<string, GitObjectInfo | null>();
  for (let start = 0; start < queries.length; start += 2000) {
    const chunk = queries.slice(start, start + 2000);
    const output = (
      await run(
        [
          "cat-file",
          "--batch-check=%(objectname) %(objecttype) %(objectsize)",
          "-z",
        ],
        chunk.join("\0") + "\0",
      )
    ).toString("utf8");
    let offset = 0;
    for (const query of chunk) {
      const missing = `${query} missing\n`;
      if (output.startsWith(missing, offset)) {
        result.set(query, null);
        offset += missing.length;
        continue;
      }
      const end = output.indexOf("\n", offset);
      const match = /^([a-f0-9]{40,64}) (blob|tree|commit|tag) (\d+)$/.exec(
        output.slice(offset, end),
      );
      if (end < 0 || !match)
        throw new Error("Некорректный ответ пакетного чтения объектов Git");
      result.set(query, {
        oid: match[1],
        type: match[2],
        size: Number(match[3]),
      });
      offset = end + 1;
    }
    if (offset !== output.length)
      throw new Error("Некорректная длина ответа объектов Git");
  }
  return result;
}

export async function readGitBlobs(
  objects: GitObjectInfo[],
  run: GitBinaryRunner,
) {
  const result = new Map<string, string>();
  let chunk: GitObjectInfo[] = [],
    bytes = 0;
  const flush = async () => {
    if (!chunk.length) return;
    const output = await run(
      ["cat-file", "--batch", "-z"],
      chunk.map((o) => o.oid).join("\0") + "\0",
    );
    let offset = 0;
    for (const object of chunk) {
      const end = output.indexOf(10, offset);
      if (
        end < 0 ||
        output.subarray(offset, end).toString("ascii") !==
          `${object.oid} blob ${object.size}`
      )
        throw new Error("Некорректный заголовок содержимого Git");
      const begin = end + 1,
        next = begin + object.size;
      if (output[next] !== 10)
        throw new Error("Некорректная длина содержимого Git");
      result.set(object.oid, output.subarray(begin, next).toString("utf8"));
      offset = next + 1;
    }
    if (offset !== output.length) throw new Error("Лишние данные в ответе Git");
    chunk = [];
    bytes = 0;
  };
  for (const object of objects) {
    if (object.size > 32 * 1024 * 1024)
      throw new GitCommandError("cat-file", {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      });
    if (chunk.length >= 256 || bytes + object.size > 8 * 1024 * 1024)
      await flush();
    chunk.push(object);
    bytes += object.size;
  }
  await flush();
  return result;
}
