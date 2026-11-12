import { readFile, writeFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { GitCommandError } from "./git-diagnostics.ts";

export const CHECKPOINT_FILE = "jiraboards-bases.json";
const schema = z.object({
  version: z.literal(1),
  bases: z.record(
    z.string(),
    z.record(z.string(), z.string().regex(/^[a-f0-9]{40,64}$/)),
  ),
});
export async function loadCheckpoints(
  directory: string,
  baseBranch: string,
  liveBranches: string[],
  digest: (value: unknown) => string,
  run: (args: string[], input?: string) => Promise<string>,
) {
  const file = join(directory, CHECKPOINT_FILE);
  let document: z.infer<typeof schema>;
  try {
    document = schema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    document = { version: 1, bases: {} };
  }
  const original = JSON.stringify(document);
  const bases = new Map(Object.entries(document.bases[baseBranch] ?? {}));
  const active = new Set(liveBranches);
  for (const branch of bases.keys())
    if (!active.has(branch)) bases.delete(branch);
  const section = `jiraboards-${digest(baseBranch)}`;
  const absentIsEmpty = (error: unknown) => {
    if (error instanceof GitCommandError && error.code === 1) return "";
    throw error;
  };
  const legacyConfig = await run([
    "config",
    "--local",
    "--get-regexp",
    `^${section}\\.base-`,
  ]).catch(absentIsEmpty);
  const names = new Map(
    liveBranches.map((branch) => [`${section}.base-${digest(branch)}`, branch]),
  );
  for (const line of legacyConfig.trim().split("\n").filter(Boolean)) {
    const [key, oid] = line.split(" "),
      branch = names.get(key);
    if (branch && !bases.has(branch) && /^[a-f0-9]{40,64}$/.test(oid))
      bases.set(branch, oid);
  }
  const prefix = `refs/jiraboards/bases/${digest(baseBranch)}/`;
  const oldRefs = (
    await run(["for-each-ref", "--format=%(refname) %(objectname)", prefix])
  )
    .trim()
    .split("\n")
    .filter(Boolean);
  const oldNames = new Map(
    liveBranches.map((branch) => [prefix + digest(branch), branch]),
  );
  for (const line of oldRefs) {
    const [ref, oid] = line.split(" "),
      branch = oldNames.get(ref);
    if (branch && !bases.has(branch)) bases.set(branch, oid);
  }
  return {
    bases,
    async save() {
      Object.defineProperty(document.bases, baseBranch, {
        value: Object.fromEntries(bases),
        enumerable: true,
        configurable: true,
        writable: true,
      });
      const serialized = JSON.stringify(document);
      if (serialized !== original || legacyConfig || oldRefs.length) {
        const temporary = file + "." + randomUUID().slice(0, 8) + ".tmp";
        try {
          await writeFile(temporary, serialized, { flag: "wx" });
          await rename(temporary, file);
        } finally {
          await rm(temporary, { force: true });
        }
      }
      // Single writes replace per-branch config/update-ref subprocesses.
      if (legacyConfig)
        await run(["config", "--local", "--remove-section", section]);
      if (oldRefs.length)
        await run(
          ["update-ref", "--stdin"],
          oldRefs.map((line) => `delete ${line.split(" ")[0]}\n`).join(""),
        );
    },
  };
}
