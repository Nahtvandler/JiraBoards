import { copyFile, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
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

// Same-origin polling is used only in development. No extra runtime package or
// WebSocket/proxy server is needed. Successful builds change this revision.
const reloadClient = `<script>
(() => {
  let revision;
  setInterval(async () => {
    try {
      const response = await fetch('/dev-version.json', { cache: 'no-store' });
      if (!response.ok) return;
      const next = (await response.json()).revision;
      if (revision && next !== revision) location.reload();
      revision = next;
    } catch { /* The API may be restarting after a server edit. */ }
  }, 1000);
})();
</script>`;

export async function signalBrowserBuild() {
  await writeFile(
    resolve(output, "dev-version.json"),
    JSON.stringify({ revision: `${Date.now()}-${Math.random()}` }),
  );
}

export async function writeHtml(development = false) {
  if (!development) {
    await copyFile(htmlTemplate, resolve(output, "index.html"));
    return;
  }
  const html = await readFile(htmlTemplate, "utf8");
  await writeFile(
    resolve(output, "index.html"),
    html.replace("</body>", `${reloadClient}</body>`),
  );
  await signalBrowserBuild();
}
