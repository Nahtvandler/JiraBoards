import {
  copyFile,
  mkdir,
  rm,
  writeFile,
  readFile,
  rename,
} from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

export const root = fileURLToPath(new URL("../", import.meta.url));
export const output = resolve(root, "dist");
export const htmlTemplate = resolve(root, "index.html");

export async function cleanOutputs() {
  await Promise.all(
    ["dist", "dist-server"].map((directory) =>
      rm(resolve(root, directory), { recursive: true, force: true }),
    ),
  );
  await mkdir(output, { recursive: true });
}

export function browserOptions(production) {
  return {
    absWorkingDir: root,
    entryPoints: { app: "src/main.tsx" },
    outdir: "dist/assets",
    bundle: true,
    platform: "browser",
    format: "esm",
    splitting: true,
    jsx: "automatic",
    target: ["es2022"],
    minify: production,
    sourcemap: production ? false : "linked",
    define: {
      "process.env.NODE_ENV": JSON.stringify(
        production ? "production" : "development",
      ),
    },
    assetNames: "[name]-[hash]",
    chunkNames: "chunks/[name]-[hash]",
    loader: { ".png": "file", ".svg": "file", ".woff2": "file" },
    legalComments: "none",
    logLevel: "info",
  };
}

export const serverOptions = {
  absWorkingDir: root,
  entryPoints: ["server/index.ts"],
  outfile: "dist-server/index.js",
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
  target: ["node24"],
  logLevel: "info",
};

// One same-origin SSE connection, emitted only into development HTML.
// The expected revision also catches changes made while the API restarts.
function reloadClient(revision) {
  return `<script>
(() => {
  const revision = ${JSON.stringify(revision)};
  const events = new EventSource('/__dev/events');
  events.addEventListener('revision', event => {
    try {
      if (JSON.parse(event.data).revision !== revision) {
        events.close();
        location.reload();
      }
    } catch { /* Ignore malformed events while the dev server restarts. */ }
  });
  window.addEventListener('pagehide', () => events.close(), { once: true });
})();
</script>`;
}

let htmlWrite = Promise.resolve();

async function writeDevelopmentHtml() {
  const revision = randomUUID();
  const html = await readFile(htmlTemplate, "utf8");
  await writeFile(
    resolve(output, "index.html"),
    html.replace("</body>", `${reloadClient(revision)}</body>`),
  );
  const serverOutput = resolve(root, "dist-server");
  await mkdir(serverOutput, { recursive: true });
  const temporary = resolve(serverOutput, `dev-reload-${revision}.tmp`);
  await writeFile(temporary, JSON.stringify({ revision }));
  await rename(temporary, resolve(serverOutput, "dev-reload.json"));
}

export function writeHtml(development = false) {
  if (!development)
    return copyFile(htmlTemplate, resolve(output, "index.html"));
  // HTML and its revision must be published together even when source and
  // template watchers finish concurrently, otherwise a reload loop is possible.
  htmlWrite = htmlWrite.catch(() => {}).then(writeDevelopmentHtml);
  return htmlWrite;
}
