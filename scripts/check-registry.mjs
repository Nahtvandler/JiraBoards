import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));

function allows(values, current) {
  if (!Array.isArray(values) || !values.length) return true;
  if (values.includes(`!${current}`)) return false;
  const positive = values.filter((value) => !value.startsWith("!"));
  return (
    !positive.length || positive.includes(current) || positive.includes("any")
  );
}

export function dependencySpecs(
  lock,
  platform = process.platform,
  arch = process.arch,
) {
  const specs = new Set();
  for (const [path, pkg] of Object.entries(lock.packages ?? {})) {
    if (
      !path ||
      pkg.link ||
      !pkg.version ||
      !allows(pkg.os, platform) ||
      !allows(pkg.cpu, arch)
    )
      continue;
    const name = path.split("node_modules/").at(-1);
    if (
      !/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) ||
      !/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i.test(pkg.version)
    ) {
      throw new Error(`Неподдерживаемая запись в package-lock.json: ${path}`);
    }
    specs.add(`${name}@${pkg.version}`);
  }
  return [...specs].sort();
}

async function main() {
  const specs = dependencySpecs(
    JSON.parse(await readFile(resolve(root, "package-lock.json"), "utf8")),
  );
  if (process.argv.includes("--list")) {
    console.log(specs.join("\n"));
    return;
  }
  // npm run supplies the actual npm CLI path; invoking it via Node works on
  // Windows too and avoids shell interpolation of package names.
  const npm = process.env.npm_execpath;
  if (!npm)
    throw new Error(
      "Запускайте через npm run check:registry (npm install не нужен).",
    );
  console.log(
    `Проверяем ${specs.length} версий для ${process.platform}-${process.arch}. Используется ваша конфигурация npm и scoped registries.`,
  );
  const failures = [];
  let cursor = 0,
    finished = 0;
  async function worker() {
    while (cursor < specs.length) {
      const spec = specs[cursor++];
      try {
        const { stdout } = await run(
          process.execPath,
          [
            npm,
            "view",
            spec,
            "version",
            "--json",
            "--prefer-online",
            "--fetch-retries=0",
            "--fetch-timeout=15000",
          ],
          {
            cwd: root,
            env: process.env,
            timeout: 25000,
            maxBuffer: 1024 * 1024,
          },
        );
        if (!stdout.trim())
          failures.push({ spec, code: "EMPTY", reason: "Версия не найдена" });
      } catch (error) {
        const code =
          String(error.stderr ?? "").match(
            /\bE(?:401|403|404|429|500|502|503|504|CONNREFUSED|CONNRESET|NOTFOUND|AI_AGAIN|TIMEDOUT|CERT[A-Z_]*)\b/,
          )?.[0] ?? (error.killed ? "TIMEOUT" : "ERROR");
        const reason =
          code === "E404"
            ? "Пакет или версия недоступны в registry для вашей учётной записи"
            : ["E401", "E403"].includes(code)
              ? "Ошибка доступа к registry"
              : "Не удалось проверить (сеть, TLS или ошибка npm)";
        failures.push({ spec, code, reason });
      }
      finished++;
      if (finished % 10 === 0 || finished === specs.length)
        console.log(`Проверено ${finished}/${specs.length}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, specs.length) }, worker));
  if (!failures.length) {
    console.log(
      "Все зафиксированные версии найдены. Теперь запустите npm ci для проверки скачивания и установки.",
    );
    return;
  }
  console.log("\nНедоступные или непроверенные зависимости:");
  for (const { spec, code, reason } of failures.sort((a, b) =>
    a.spec.localeCompare(b.spec),
  ))
    console.log(`${spec} | ${code} | ${reason}`);
  console.log(
    "\nМожно прислать этот список без адреса registry, .npmrc, токенов и полного лога npm.",
  );
  console.log(
    "Проверяется доступность метаданных; скачивание архивов и install-скрипты проверит npm ci.",
  );
  process.exitCode = 1;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(
      error instanceof Error ? error.message : "Ошибка проверки registry",
    );
    process.exitCode = 1;
  });
}
